import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { PreferenceDefaultsPanel, displayPreferenceGroup } from "../components/settings/preference-defaults.tsx";
import { PreferenceReset } from "../components/settings/preference-reset.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { AppearanceSettings, UserSettings } from "../src/core/index.ts";

(globalThis as Record<string, unknown>).React = React;

it("resets only the listed display fields, preserving explicit false/null and later edits on undo", () => {
	const unrelated = { theme: "custom", fontFamily: "private-font", background: null, classroom: { answerFontSize: 24 } };
	const layout = { transcriptMaxWidth: 56, codeLigatures: false, adaptiveQuestions: true };
	const sizes = { proseFontSize: 18, questionFontSize: 20 };
	const keys = ["adaptiveQuestions", "transcriptMaxWidth", "compactSessionList", "sessionNameSerif", "codeLigatures"] as const;
	const appearance: AppearanceSettings = { ...unrelated, ...layout, ...sizes };
	const reset = displayPreferenceGroup(appearance, keys);
	assert.deepEqual(reset.value, layout);
	const after = reset.replace();
	assert.deepEqual(after, { ...unrelated, ...sizes });
	const next = displayPreferenceGroup(after, ["proseFontSize", "questionFontSize"]).replace();
	assert.deepEqual(next, unrelated);
	const undo = displayPreferenceGroup(next, keys).replace({ ...reset.value, theme: "not-allowed" });
	assert.deepEqual(undo, { ...unrelated, ...layout });
	assert.deepEqual(appearance, { ...unrelated, ...layout, ...sizes });
});

it("shows six independent reset groups without exposing user values in either language", () => {
	const record: UserSettings = {
		version: 1, appearance: { theme: "private-theme", classroom: { usageSummary: "icon" }, expandByDefault: { why: true } },
		agent: { prompts: { "private-prompt": true }, tools: { explain: true } },
	};
	for (const language of ["en", "zh"] as const) {
		const markup = renderToStaticMarkup(<LanguageProvider initial={language}>
			<PreferenceDefaultsPanel record={record} save={async () => { throw new Error("read-only mount"); }} />
		</LanguageProvider>);
		assert.doesNotMatch(markup, /private-|\bexplain\b/);
		if (language === "en") assert.doesNotMatch(markup, /[\u4e00-\u9fff]/u);
		const { document } = parseHTML(markup);
		assert.equal(document.querySelectorAll("button").length, 6);
		const enabled = Array.from(document.querySelectorAll("button:not(:disabled)")).map(el => el.getAttribute("data-testid"));
		assert.deepEqual(enabled, ["reset-classroom", "reset-expanded"]);
	}
});

it("keeps values on failure, blocks duplicate writes and forgets undo after another edit", async t => {
	const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
	const globals = { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const root = createRoot(document.querySelector("#root")!);
	t.after(async () => {
		await act(async () => root.unmount());
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	type Pref = { level: number };
	const writes: (Pref | undefined)[] = [];
	let acknowledge!: (result: boolean) => void;
	let edit!: (value?: Pref) => void;
	function Fixture() {
		const [value, set] = useState<Pref | undefined>({ level: 2 });
		edit = set;
		return <LanguageProvider initial="en"><PreferenceReset name="Group" testId="reset" value={value}
			change={async next => {
				writes.push(next);
				const success = await new Promise<boolean>(done => { acknowledge = done; });
				if (success) set(next);
				return success;
			}} /></LanguageProvider>;
	}
	await act(async () => root.render(<Fixture />));
	const button = document.querySelector("button")!;
	const click = () => act(async () => button.click());
	await click();
	assert.equal(button.disabled, true);
	await click();
	assert.equal(writes.length, 1);
	await act(async () => acknowledge(false));
	assert.ok(document.querySelector("[role=alert]"));
	assert.equal(button.disabled, false);
	await click();
	await act(async () => acknowledge(true));
	assert.equal(document.querySelector("[role=alert]"), null);
	assert.equal(button.textContent, "Undo reset");
	await click();
	await act(async () => acknowledge(false));
	assert.equal(button.textContent, "Undo reset");
	await click();
	await act(async () => acknowledge(true));
	assert.deepEqual(writes, [undefined, undefined, { level: 2 }, { level: 2 }]);
	await click();
	await act(async () => acknowledge(true));
	await act(async () => edit({ level: 3 }));
	await act(async () => edit(undefined));
	assert.equal(button.disabled, true);
	assert.doesNotMatch(button.textContent!, /Undo/);
});
