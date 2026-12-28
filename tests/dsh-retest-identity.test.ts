import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseHTML } from "linkedom";
import React, { act, createElement as e } from "react";
import type { RetestDetail } from "../src/core/dsh-workspace.ts";
import { retestRef } from "../src/core/retest-ref.ts";

test("copies of a shared question keep independent selections, active rows and drafts during slow course switches", async t => {
	const dom = parseHTML("<!doctype html><html><body></body></html>");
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
	const { RetestDialog } = await import("../components/dsh/retest.tsx");
	const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const rows: RetestDetail[] = ["a", "b"].map(course => ({
		id: "c".repeat(64), questionVersion: "d".repeat(64), course, messageId: "m", title: course,
		time: 20, kind: "explain", preview: "Same", question: "Explain 3 + 4.", status: "pending", reason: "incorrect",
	}));
	const dialog = e(LanguageProvider, { initial: "zh", children: e(WorkspaceProvider, { children: e(RetestDialog, {
		initialSpace: "", close: () => assert.fail("a selection cannot close the dialog"),
	}) }) });
	const unexpected: string[] = [];
	let hold: Promise<void> | undefined;
	const stale: unknown[] = [];
	let changed = false;
	const model = { id: "demo", provider: "fixture" };
	const fixture = await mountPluginChrome({ activate() {} }, dialog, {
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
			if (url === "/api/models" && method === "GET") return Response.json({ providers: [{ keyPresent: true }], slots: { strong: { model } }, models: [model] });
			if (url === "/api/dsh-workspace" && method === "GET") return Response.json({
				spaces: ["A", "B"].map(name => ({ id: name, name, root: "fixture:/" + name, output: "DSHLearn" })),
				courses: { a: { spaceId: "A" }, b: { spaceId: "B" } }, flavor: { mode: "learn" }, tasks: [], approvals: [], permissions: [], traces: {}, creator: {},
			});
			if (url === "/api/dsh-workspace" && method === "POST") {
				const request = JSON.parse(String(init?.body));
				if (request.action === "retest-list") {
					const items = rows.filter(row => !request.space || row.course.toUpperCase() === request.space);
					return Response.json({
						items, selectable: items.map(retestRef), counts: { pending: items.length, skipped: 0, passed: 0 }, total: items.length, offset: 0,
					});
				}
				if (request.action === "retest-detail") {
					const row = rows.find(r => r.course === request.course);
					if (changed) {
						stale.push(request);
						return Response.json({ error: "复测题目已变化，请刷新后重试。" }, { status: 409 });
					}
					assert.equal(request.questionVersion, row?.questionVersion);
					if (row?.course === "b") await hold;
					return Response.json(row);
				}
			}
			unexpected.push(method + " " + url);
			throw new Error("Unexpected request");
		},
	});
	close = fixture.close;
	const { document, click } = fixture;
	const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="retest-' + id + '"]');
	const answer = () => byId("answer") as HTMLTextAreaElement | null;
	const type = async (value: string) => {
		const field = answer()!;
		await act(async () => field.focus());
		await act(async () => {
			Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(byId("check")?.hasAttribute("disabled"), false);
	};
	await act(async () => { await delay(0); });
	const list = () => Array.from(document.querySelectorAll<HTMLElement>("[data-retest-id]"));
	assert.equal(list().length, 2);
	const checks = document.querySelectorAll<HTMLInputElement>("[data-retest-select]");
	assert.deepEqual(Array.from(checks, c => c.getAttribute("aria-label")), ["选择题目 A · Same", "选择题目 B · Same"]);
	await click(checks[0]!);
	assert.deepEqual(Array.from(checks, c => !!c.checked), [true, false]);
	assert.deepEqual(list().map(b => b.getAttribute("aria-current")), ["true", "false"]);
	await click(byId("offline")!);
	await type("only in A");
	let release!: () => void;
	hold = new Promise<void>(resolve => { release = resolve; });
	await click(list()[1]!);
	assert.equal(answer(), null);
	assert.equal(byId("skip"), null);
	assert.equal(byId("check"), null);
	await act(async () => { release(); });
	assert.deepEqual(list().map(b => b.getAttribute("aria-current")), ["false", "true"]);
	// On a fresh mount React initializes LinkeDOM textareas via defaultValue.
	assert.equal(answer()?.defaultValue, "");
	await type("only in B");
	await click(list()[0]!);
	assert.equal(answer()?.defaultValue, "only in A");
	await click(list()[1]!);
	assert.equal(answer()?.defaultValue, "only in B");
	const scope = async (value: string) => {
		await click(document.querySelector<HTMLElement>('button[aria-label^="复测工作区"]')!);
		await click(document.querySelector<HTMLElement>('[role="menuitemradio"][value="' + value + '"]')!);
		await act(async () => { await delay(0); });
		assert.equal(list().length, 1);
	};
	await scope("A");
	assert.equal(answer()?.defaultValue, "only in A");
	await scope("B");
	assert.equal(answer()?.defaultValue, "only in B");
	await scope("A");
	assert.equal(answer()?.defaultValue, "only in A");
	// A late source rewrite must block both navigation and practice launch.
	changed = true;
	await click(byId("source")!);
	await click(byId("variant")!);
	assert.equal(byId("send")?.hasAttribute("disabled"), false);
	await click(byId("send")!);
	const expected = { action: "retest-detail", space: "A", ...retestRef(rows[0]!) };
	assert.deepEqual(stale, [expected, expected]);
	assert.deepEqual(unexpected, []);
});
