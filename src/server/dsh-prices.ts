import { builtinProviders, getBuiltinModels, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { ModelCatalogEntry } from "../core/contracts/models.ts";

// Official list prices verified 2026-12-17. These are separate tariffs,
// not FX conversions. Model names alone do not identify a billing route.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// https://api-docs.deepseek.com/quick_start/pricing/
export function deepSeekOffPeak(provider: string, id: string): ModelCatalogEntry["deepSeekOffPeak"] {
	if (provider !== "deepseek-official") return;
	switch (id) {
		case "deepseek-flash":
		case "deepseek-v4-flash":
		case "deepseek-v4-flash-vision-exp":
			return {
				CNY: { input: 1, cacheRead: 0.02, output: 4 },
				USD: { input: 0.15, cacheRead: 0.003, output: 0.6 },
			};
		case "deepseek-v4-pro":
			return {
				CNY: { input: 4.5, cacheRead: 0.15, output: 13.5 },
				USD: { input: 0.66, cacheRead: 0.022, output: 1.98 },
			};
	}
}

type Quote = NonNullable<ModelCatalogEntry["dshQuote"]>;
type PriceIndex = {
	prices: Map<string, Quote["quotes"]>;
	models: Map<string, Model<Api>[]>;
	ids: Map<string, Set<string>>;
	names: Map<string, Set<string>>;
};
let index: PriceIndex | undefined;

// Preserve version boundaries (4.1 vs 41), variants and billing suffixes.
function modelKey(value: string) {
	return value.normalize("NFKC").trim().toLowerCase()
		.replace(/(\d)\.(?=\d)/g, "$1-").replace(/[\s_-]+/g, "-");
}

// Rebuild from the same local pi-ai release as the adapter. Do not use
// materialized custom models' NO_COST defaults as proof of a zero rate.
function priceIndex() {
	if (index) return index;
	const prices: PriceIndex["prices"] = new Map();
	const models: PriceIndex["models"] = new Map();
	const ids: PriceIndex["ids"] = new Map();
	const names: PriceIndex["names"] = new Map();
	for (const { id: provider } of builtinProviders()) {
		for (const model of getBuiltinModels(provider as BuiltinProvider)) {
			const { id, name, cost } = model;
			if (![cost.input, cost.output].every(n => Number.isFinite(n) && n >= 0)) continue;
			const list = models.get(id) ?? [];
			list.push(model);
			models.set(id, list);
			const rows = prices.get(id) ?? [];
			rows.push({ provider, input: cost.input, output: cost.output });
			prices.set(id, rows);
			for (const [aliases, key] of [[ids, modelKey(id)], [names, modelKey(name)]] as const) {
				const matches = aliases.get(key) ?? new Set<string>();
				matches.add(id);
				aliases.set(key, matches);
			}
		}
	}
	// LOCAL REFERENCE ROWS: models routed providers already bill but the
	// bundled pi-ai catalog has not picked up yet. Official Kimi K3 pricing
	// (per MTok, USD), verified 2026-12-24 against the K3 series table:
	// kimi-k3.2-flash — input $0.30, output $1.20, cache hit $0.006,
	// cache write (5m) $0.30, 1h write $0.60.
	// https://platform.moonshot.ai/docs/pricing/chat
	// Injected only while the catalog lacks every spelling of the model, so
	// an upstream row supersedes this wholesale instead of splitting evidence.
	if (!prices.has("kimi-k3.2-flash") && !prices.has("k3.2-flash")) {
		const cost = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3, cacheWrite1h: 0.6 };
		for (const id of ["kimi-k3.2-flash", "k3.2-flash"]) {
			const model = { id, name: "Kimi K3.2 Flash", provider: "moonshotai", api: "openai-completions", cost } as unknown as Model<Api>;
			models.set(id, [model]);
			prices.set(id, [{ provider: "moonshotai", input: cost.input, output: cost.output }]);
			for (const [aliases, key] of [[ids, modelKey(id)], [names, modelKey("Kimi K3.2 Flash")]] as const) {
				const matches = aliases.get(key) ?? new Set<string>();
				matches.add(id);
				aliases.set(key, matches);
			}
		}
	}
	index = { prices, models, ids, names };
	return index;
}

function resolveQuote(provider: string, id: string, name?: string): (Quote & { resolved?: string }) | undefined {
	if (provider === "deepseek-official" || provider === "deepseek-account") return;
	const { prices: catalog, ids, names } = priceIndex();
	const exact = catalog.get(id)?.find(row => row.provider === provider);
	if (exact) return { source: "catalog", quotes: [exact] };
	const target = id.trim().replace(/^auto\//i, "");
	if (/(?:[-_: ]free|\(free\))$/i.test(target)) return { source: "free-label", quotes: [] };
	// Magpie uses route/model and appends the route to the display name.
	// Other namespaces need corroboration from the displayed model name.
	const label = name?.split(/\s+·\s+/)[0]?.trim();
	const leaf = target.match(/^[^/]+\/(.+)$/)?.[1];
	const routed = provider === "magpie" || provider === "magpie-responses";
	const candidates = [target];
	if (leaf && (routed || (label && modelKey(label) === modelKey(leaf)))) candidates.push(leaf);
	// An opaque routed alias can carry a full catalog name. Never let a
	// shorter display name erase an explicit version, variant or price tier.
	if (routed && label && /\d/.test(label) && /^[a-z]+$/i.test(leaf ?? target)) candidates.push(label);
	for (const candidate of candidates) {
		const key = modelKey(candidate);
		const matches = ids.get(key) ?? names.get(key);
		const resolved = catalog.has(candidate) ? candidate :
			matches?.size === 1 ? matches.values().next().value : undefined;
		if (!resolved) continue;
		const quotes = catalog.get(resolved)?.filter(q => q.input > 0 || q.output > 0);
		if (quotes?.length) return { source: "reference", quotes, resolved };
	}
}

export function dshQuote(provider: string, id: string, name?: string): ModelCatalogEntry["dshQuote"] {
	const match = resolveQuote(provider, id, name);
	if (match) return { source: match.source, quotes: match.quotes };
}

/** A routed model's list price is an estimate. Require agreement on the
 * entire tariff (including cached input, cache writes and context tiers).
 * A picker label alone cannot identify the model of a historical turn. */
export function dshReferenceModel(provider: string, id: string) {
	const match = resolveQuote(provider, id);
	if (!match?.resolved || match.source !== "reference") return;
	const candidates = priceIndex().models.get(match.resolved)?.filter(m => m.cost.input > 0 || m.cost.output > 0);
	const first = candidates?.[0];
	if (first && candidates?.every(m => isDeepStrictEqual(m.cost, first.cost))) return first;
}
