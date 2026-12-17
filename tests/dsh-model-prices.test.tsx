import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../components/ui-language.tsx";
import { ModelMenuList } from "../components/settings/model-menu.tsx";
import type { ModelCatalogEntry } from "../src/core/contracts/models.ts";
import { deepSeekOffPeak, dshQuote } from "../src/server/dsh-prices.ts";

function model(id: string, provider = "deepseek-official"): ModelCatalogEntry {
	return {
		id, provider, name: id, input: ["text"], reasoning: true, supportedLevels: ["high"],
		cost: null, dshQuote: dshQuote(provider, id), deepSeekOffPeak: deepSeekOffPeak(provider, id), contextWindow: 1048576, maxTokens: null,
	};
}

test("official DeepSeek rows show both rate periods with localized cache details", () => {
	const models = [model("deepseek-flash"), model("deepseek-v4-pro")];
	const menu = (language: "zh" | "en") => renderToStaticMarkup(<LanguageProvider initial={language}>
		<ModelMenuList models={models} effectiveProvider={undefined} effectiveId={undefined} onPick={() => {}} />
	</LanguageProvider>);
	const zh = menu("zh");
	assert.ok(zh.includes("¥1–2 / ¥4–8") && zh.includes("¥4.5–9 / ¥13.5–27"));
	assert.ok(zh.includes("缓存命中 ¥0.02–0.04") && zh.includes("缓存命中 ¥0.15–0.3"));
	assert.ok(zh.includes("北京时间") && !zh.includes("价格未知"));
	const en = menu("en");
	assert.ok(en.includes("$0.15–0.3 / $0.6–1.2") && en.includes("$0.66–1.32 / $1.98–3.96"));
	assert.ok(en.includes("Cache hit $0.003–0.006") && en.includes("Cache hit $0.022–0.044"));
});

test("DeepSeek list prices do not follow model names into custom providers or subscriptions", () => {
	for (const route of ["openrouter", "deepseek-account", "my-local-endpoint"]) {
		assert.equal(deepSeekOffPeak(route, "deepseek-flash"), undefined);
	}
	assert.equal(deepSeekOffPeak("deepseek-official", "unknown"), undefined);
	assert.deepEqual(model("deepseek-v4-flash").deepSeekOffPeak, model("deepseek-flash").deepSeekOffPeak);
});

test("imported models distinguish estimates, zero quotes and free labels in both languages", () => {
	const models = [model("auto/deepseek-v4.1-flash", "magpie-responses"), model("auto/hy4-flash-free", "magpie"),
		model("claude-sonnet-5-5", "arena"), model("beam-contributor", "opencode-go")];
	const menu = (language: "zh" | "en") => renderToStaticMarkup(<LanguageProvider initial={language}>
		<ModelMenuList models={models} effectiveProvider={undefined} effectiveId={undefined} onPick={() => {}} />
	</LanguageProvider>);
	const zh = menu("zh");
	assert.ok(zh.includes("参考 $2 / $10") && zh.includes("标注免费") && zh.includes("目录 $0"));
	assert.ok(!zh.includes("价格未知") && !zh.includes("¥"));
	assert.ok(menu("en").includes("Free label"));
	assert.ok(models.every(m => m.cost === null));
});
