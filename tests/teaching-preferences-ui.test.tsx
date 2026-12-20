import assert from "node:assert/strict";
import { it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { TEACHING_CHOICES, parseTeachingPreferences, type AgentSettings } from "../src/core/index.ts";
import { LanguageProvider } from "../components/ui-language.tsx";
import { localize } from "../components/ui-messages.ts";
import { TeachingPreferencesPanel } from "../components/settings/teaching-preferences.tsx";
import { STUDY_PRESETS, TEACHING_COPY } from "../components/settings/teaching-options.ts";

(globalThis as Record<string, unknown>).React = React;
function panel(language: "zh" | "en", agent?: AgentSettings) {
	const markup = renderToStaticMarkup(<LanguageProvider initial={language}>
		<TeachingPreferencesPanel agent={agent} save={async () => false} openMechanics={() => {}} />
	</LanguageProvider>);
	const { document } = parseHTML(markup);
	return { markup, find: (key: string) => document.querySelector<HTMLButtonElement>(`[data-testid="teaching-${key}"]`)! };
}

it("shows automatic choices, explains each option in both languages and preserves unrelated agent settings", () => {
	const zh = panel("zh");
	const en = panel("en", { prompts: { custom: true }, tools: { explain: true } });
	assert.equal(zh.find("reset").disabled, true);
	assert.equal(en.find("reset").disabled, true);
	assert.match(zh.markup, /学习偏好/);
	assert.match(en.markup, /Create mode and assistant tasks stay unchanged/);
	assert.doesNotMatch(en.markup, /[\u4e00-\u9fff]/u);
	assert.doesNotMatch(en.markup, /custom/);
	for (const [key, options] of Object.entries(TEACHING_CHOICES)) {
		assert.equal(zh.find(key).textContent, "自动");
		assert.equal(en.find(key).textContent, "Auto");
		const copy = TEACHING_COPY[key as keyof typeof TEACHING_COPY];
		assert.deepEqual(Object.keys(copy.choices), [...options]);
		for (const [label, hint] of Object.values(copy.choices)) {
			assert.notEqual(localize(label, "en"), label);
			assert.notEqual(localize(hint, "en"), hint);
		}
	}
});

it("describes the selected preferences and the rule for preserving original exercises", () => {
	const { markup, find } = panel("zh", { teaching: { assessment: "challenge", finale: "offer", materials: "original" } });
	assert.equal(find("assessment").textContent, "逐级挑战");
	assert.equal(find("finale").textContent, "先问我");
	assert.match(markup, /保留原题时，出题偏好只用于新编题/);
	assert.match(markup, /结课前询问是否要做一道带多个小问的综合场景题/);
	assert.equal(find("reset").disabled, false);
});

it("study presets start unselected and offer only recognized independent choices without changing source questions", () => {
	for (const { id, name, choices } of STUDY_PRESETS) {
		assert.equal("materials" in choices, false);
		assert.deepEqual(parseTeachingPreferences(choices), choices);
		for (const lang of ["zh", "en"] as const) {
			const { find } = panel(lang, { teaching: { materials: "original" } });
			assert.equal(find("preset-" + id).textContent, localize(name, lang));
			assert.equal(find("preset-" + id).getAttribute("aria-pressed"), "false");
			assert.equal(find("preset-apply"), null);
		}
	}
});
