import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import React, { act, createElement as e } from "react";
import type { RetestDetail } from "../src/core/dsh-workspace.ts";
import type { RetestDraft } from "../components/dsh/retest-card.tsx";

test("unscored local records stay out of retest drafts, grading and variations, with literal text at comparison", async t => {
	const dom = parseHTML("<!doctype html><html><body></body></html>");
	// Install a DOM before the renderer detects support for textarea input events.
	Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
	Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat", configurable: true });
	const saved = new Map(["React", "window", "document", "getSelection"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	const prefix = process.env.LH_RELEASE_PREFIX;
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await close?.(); }
		finally {
			if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
			else process.env.LH_RELEASE_PREFIX = prefix;
			for (const [key, value] of saved) {
				if (value) Object.defineProperty(globalThis, key, value);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	Object.assign(globalThis, { React, document: dom.document, window: dom.window });
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const { RetestCard } = await import("../components/dsh/retest-card.tsx");
	const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const answer = "old-only  A. 5\n**my original notes**\n<b>ungraded</b> & 3 < 5";
	const detail: RetestDetail = {
		id: "exercise", course: "fixture", questionVersion: "a".repeat(64), messageId: "m1", title: "Arithmetic", time: 20, kind: "practice",
		preview: "New exercise", question: "Explain 3 + 4.", status: "pending", reason: "incorrect", solution: "Seven.",
		retained: [
			{ time: 10, outcome: "independent", answer }, { time: 10, outcome: "assisted", answer: "old-only B" },
			{ time: 12, outcome: "skipped" }, { time: 13, outcome: "incorrect", answer: "old-only C" },
		],
	};
	const initial = structuredClone(detail), drafts = new Map<string, RetestDraft>(), unexpected: string[] = [];
	const forbidden = () => assert.fail("reading an old record must not commit, lock, reload or navigate");
	const card = (language: "en" | "zh", item = detail, cache = drafts) => e(LanguageProvider, {
		initial: language, key: JSON.stringify([language, item.course, item.id, item.questionVersion]), children:
		e(WorkspaceProvider, { children: e(RetestCard, {
			detail: item, drafts: cache, locked: false, focusAnswer: 0, setLocked: forbidden, close: forbidden, reload: forbidden, commit: forbidden,
		}) }),
	});
	const fixture = await mountPluginChrome({ activate() {} }, card("en"), {
		pathname: "/",
		prepareDom({ document, window }) {
			Object.defineProperty(document, "oninput", { value: null, configurable: true });
			for (const method of ["scrollTo", "scrollIntoView"]) Object.defineProperty(window.HTMLElement.prototype, method, { value() {}, configurable: true });
			Object.assign(window, { getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }) });
		},
		catalogFetch: async () => Response.json({ plugins: [], directory: "fixture:/empty" }),
		async fetch(input, init) {
			const url = String(input), method = init?.method ?? "GET";
			if (url === "/api/settings" && method === "GET") return Response.json({ settings: { version: 1 } });
			if (url === "/api/models" && method === "GET") return Response.json({ providers: [], slots: {}, models: [] });
			if (url === "/api/dsh-workspace" && method === "GET") return Response.json({
				spaces: [], courses: {}, flavor: { mode: "learn" }, tasks: [], approvals: [], permissions: [], traces: {}, creator: {},
			});
			unexpected.push(method + " " + url);
			throw new Error("Unexpected request");
		},
	});
	close = fixture.close;
	const { document } = fixture;
	const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="retest-' + id + '"]');
	const field = byId("answer") as HTMLTextAreaElement;
	assert.equal(field.value, "");
	assert.equal(byId("retained"), null);
	assert.match(document.body.textContent!, /unscored local record/);
	assert.doesNotMatch(document.body.textContent!, /old-only/);
	const typed = "I added 3 to 4.";
	await act(async () => field.focus());
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, typed);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	assert.equal(drafts.size, 1);
	assert.equal([...drafts.values()][0]?.answer, typed);
	await fixture.click(byId("variant")!);
	const variant = document.querySelector<HTMLTextAreaElement>(".ds-retest-variant textarea")!;
	assert.ok(variant.value.includes(detail.question));
	assert.doesNotMatch(variant.value, /old-only|Seven\.|I added/);
	await fixture.click(byId("cancel-variant")!);
	// After remount React initializes LinkeDOM textareas through defaultValue.
	const answerText = () => (byId("answer") as HTMLTextAreaElement).defaultValue;
	assert.equal(answerText(), typed);
	// A matching sequence alone cannot reclaim another course or revision's draft.
	for (const other of [{ ...detail, course: "second" }, { ...detail, question: "New question", questionVersion: "b".repeat(64) }]) {
		await fixture.render(card("en", other));
		assert.equal(answerText(), "");
		assert.equal(byId("retained"), null);
		await fixture.render(card("en"));
		assert.equal(answerText(), typed);
	}
	await fixture.click(byId("check")!);
	const seen = structuredClone(drafts);
	assert.deepEqual([...seen.values()].map(d => [d.answer, d.stage]), [[typed, "assess"], ["", "write"], ["", "write"]]);
	for (const language of ["en", "zh"] as const) {
		if (language === "zh") await fixture.render(card(language));
		const details = byId("retained")!;
		assert.equal(details.localName, "details");
		assert.equal(details.hasAttribute("open"), false);
		assert.equal(details.querySelector("summary")!.textContent, language === "en" ? "View unscored local records" : "查看未计分的本机记录");
		// LinkeDOM leaves native disclosures to the browser. Inspect the supplied
		// headings and literal, selectable answer text without synthesizing a click.
		details.setAttribute("open", "");
		assert.deepEqual([...details.querySelectorAll("h4")].map(node => node.textContent), language === "en"
			? ["Correct without help", "Correct with help", "Skipped", "Review again"]
			: ["独立答对", "借助提示答对", "已跳过", "仍需复测"]);
		assert.equal(details.querySelector("section > div")!.textContent, answer);
		assert.equal(details.querySelector("b, a, textarea, input, button"), null);
		assert.ok(byId("compare")!.textContent!.includes(typed));
		details.removeAttribute("open");
		assert.deepEqual(drafts, seen);
	}
	// No comparison step is available on tool-only cards or immediately after
	// a skip. Keep history behind a closed disclosure without revealing a key.
	const skipped: RetestDetail = { ...detail, status: "skipped", last: { time: 30, outcome: "skipped" } };
	const cache = new Map<string, RetestDraft>();
	await fixture.render(card("en", skipped, cache));
	assert.equal(cache.size, 1);
	cache.set([...cache.keys()][0]!, { time: 30, answer: "", picks: [], stage: "done" });
	for (const item of [skipped, { ...detail, kind: "plugin" as const, status: "skipped" as const }]) {
		await fixture.render(card(item === skipped ? "zh" : "en", item, item === skipped ? cache : new Map()));
		const records = byId("retained")!;
		assert.equal(records.localName, "details");
		assert.equal(records.hasAttribute("open"), false);
		assert.equal(records.querySelector("section > div")!.textContent, answer);
		assert.equal(byId("answer"), null);
		assert.doesNotMatch(document.body.textContent!, /Seven\.|I added|when you compare answers|可在对照答案时查看/);
	}
	await fixture.render(card("zh", { ...detail, retained: undefined }, new Map()));
	assert.equal(byId("retained"), null);
	assert.doesNotMatch(document.body.textContent!, /未计分|old-only/);
	assert.deepEqual(detail, initial);
	assert.deepEqual(unexpected, []);
});
