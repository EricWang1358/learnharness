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
let index: Map<string, Quote["quotes"]> | undefined;

// Rebuild from the same local pi-ai release as the adapter. Do not use
// materialized custom models' NO_COST defaults as proof of a zero rate.
function priceIndex() {
	if (index) return index;
	index = new Map();
	for (const { id: provider } of builtinProviders()) {
		for (const { id, cost } of getBuiltinModels(provider as BuiltinProvider)) {
			if (![cost.input, cost.output].every(n => Number.isFinite(n) && n >= 0)) continue;
			const rows = index.get(id) ?? [];
			rows.push({ provider, input: cost.input, output: cost.output });
			index.set(id, rows);
		}
	}
	return index;
}

export function dshQuote(provider: string, id: string): ModelCatalogEntry["dshQuote"] {
	if (provider === "deepseek-official" || provider === "deepseek-account") return;
	const catalog = priceIndex();
	const exact = catalog.get(id)?.find(row => row.provider === provider);
	if (exact) return { source: "catalog", quotes: [exact] };
	// "auto/" is a routing group. Keep all other namespaces, versions and
	// suffixes intact. Never interpret a free alias as the paid base model.
	const target = id.replace(/^auto\//, "");
	if (/(?:-|:)free$/i.test(target)) return { source: "free-label", quotes: [] };
	const quotes = catalog.get(target)?.filter(q => q.input > 0 || q.output > 0);
	if (quotes?.length) return { source: "reference", quotes };
}
