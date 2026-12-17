import { builtinProviders, getBuiltinModels, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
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
type PriceIndex = { prices: Map<string, Quote["quotes"]>; ids: Map<string, Set<string>>; names: Map<string, Set<string>> };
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
	const ids: PriceIndex["ids"] = new Map();
	const names: PriceIndex["names"] = new Map();
	for (const { id: provider } of builtinProviders()) {
		for (const { id, name, cost } of getBuiltinModels(provider as BuiltinProvider)) {
			if (![cost.input, cost.output].every(n => Number.isFinite(n) && n >= 0)) continue;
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
	index = { prices, ids, names };
	return index;
}

export function dshQuote(provider: string, id: string, name?: string): ModelCatalogEntry["dshQuote"] {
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
		if (quotes?.length) return { source: "reference", quotes };
	}
}
