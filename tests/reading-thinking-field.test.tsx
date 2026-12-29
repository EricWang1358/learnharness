import React from "react";
(globalThis as Record<string, unknown>).React = React;
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ReadingThinkingField } from "../components/reading-thinking.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";

describe("the reading-thinking field (owner round, 2026-10-07)", () => {
	it("keeps a reserved reading note visible and only enables the mic to finish an existing recording", () => {
		const noop = () => {};
		for (const active of [false, true]) {
			const { document } = parseHTML(renderToStaticMarkup(
				<ReadingThinkingField value="saved note" revision={0} onChange={noop} claim readOnly
					dictation={{ active, phase: active ? "recording" : "idle", destinationId: "reading", levelRef: { current: 0 },
						error: null, cancel: noop, clearError: noop, toggle: noop, stop: noop, toggleFor: noop,
						finish: async () => {}, finishFor: async () => {} }} />,
			));
			const field = document.querySelector('[role="textbox"]')!;
			assert.equal(field.getAttribute("aria-readonly"), "true");
			assert.equal(field.textContent, "saved note");
			assert.equal(document.querySelector('[data-testid="reading-dictation-toggle"]')?.hasAttribute("disabled"), !active);
		}
	});

	it("carries vertical padding — the 1px-scrollbar absorption", () => {
		const html = renderToStaticMarkup(
			<ReadingThinkingField value="" revision={0} onChange={() => {}} claim={false} />,
		);
		// The fix (empirically diagnosed): Source Sans 3's font box (22px at
		// 16px) exceeds lh-input's 20px line box by 1px; Chromium counts that
		// in scrollHeight and a zero-padding field-sizing textarea becomes a
		// permanent 1px scroll (a bar shown empty AND at every expansion below
		// max-h). py-0.5 absorbs it — the composer/dock fields get the same
		// absorption implicitly from py-2. Line-height stays 1.25 (caret law).
		assert.ok(html.includes("py-0.5"), "the vertical padding is on the textarea");
		// The cap survives: growth past max-h-40 still scrolls honestly.
		assert.ok(html.includes("max-h-40"), "the 160px growth cap stays");
	});

	for (const scenario of [
		{ locale: "en", caption: "Thinking while reading", hint: "Whatever comes to mind as you read." },
		{ locale: "zh", caption: "阅读思路", hint: "写下阅读时想到的内容。" },
	] as const) {
		it(`uses the visible caption as the textbox name (${scenario.locale})`, () => {
			for (const value of ["", "A draft"]) {
				const html = renderToStaticMarkup(
					<LanguageProvider initial={scenario.locale}>
						<ReadingThinkingField value={value} revision={0} onChange={() => {}} claim={false} />
					</LanguageProvider>,
				);
				const { document } = parseHTML(html);
				const container = document.querySelector('[data-testid="reading-thinking-field"]');
				assert.ok(container);
				assert.equal(container.querySelector("span")?.textContent, scenario.caption);
				const textbox = container.querySelector('[role="textbox"]');
				assert.ok(textbox);
				assert.equal(textbox.getAttribute("aria-label"), scenario.caption);
				assert.equal(textbox.getAttribute("aria-placeholder"), scenario.hint);
				assert.equal(textbox.textContent, value);
			}
		});
	}
});
