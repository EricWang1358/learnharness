import assert from "node:assert/strict";
import test from "node:test";
import React, { act, createElement as e } from "react";
import type { RetestDetail } from "../src/core/dsh-workspace.ts";
import type { RetestDraft } from "../components/dsh/retest-card.tsx";

test("review receipts distinguish unavailable, pending and delivered courses without dropping drafts", async t => {
	const saved = Object.getOwnPropertyDescriptor(globalThis, "React");
	const prefix = process.env.LH_RELEASE_PREFIX;
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await close?.(); }
		finally {
			if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
			else process.env.LH_RELEASE_PREFIX = prefix;
			if (saved) Object.defineProperty(globalThis, "React", saved);
			else Reflect.deleteProperty(globalThis, "React");
		}
	});
	Object.assign(globalThis, { React });
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const { RetestCard } = await import("../components/dsh/retest-card.tsx");
	const { RetestDialog } = await import("../components/dsh/retest.tsx");
	const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const unexpected: string[] = [];
	const forbidden = () => assert.fail("polling never saves, navigates or reloads a question");
	const draftKey = JSON.stringify(["a", "draft", "v1"]);
	const drafts = new Map<string, RetestDraft>([[draftKey, { answer: "my draft", picks: [], stage: "write" }]]);
	function card(course: string, id: string) {
		const detail: RetestDetail = {
			id, course, questionVersion: "v1", messageId: "m1", title: course, time: 20, kind: "practice",
			preview: "Example", question: "Explain 3 + 4.", status: "pending", reason: "incorrect",
		};
		if (id !== "draft") {
			detail.last = { time: 20, outcome: "independent", answer: "7" };
			detail.status = "passed";
			detail.pendingRetests = 1;
		}
		return e("div", { id, key: id }, e(RetestCard, {
			detail, drafts, locked: false, focusAnswer: 0, setLocked: forbidden, close: forbidden, reload: forbidden, commit: forbidden,
		}));
	}
	function Save() {
		const w = useWorkspace()!;
		return e("button", { id: "save", onClick: () => w.reportRetestSync("b", 1) });
	}
	const cards = e(LanguageProvider, { initial: "zh", children: e(WorkspaceProvider, { children: [
		card("a", "a"), card("b", "b"), card("a", "draft"), e(Save, { key: "save" }),
		e(RetestDialog, { key: "dialog", initialSpace: "space", close: forbidden }),
	] }) });
	const initial = { versions: { a: "1", b: "1" }, added: 0, unavailable: 1, pendingRetests: { a: 1, b: 2 } };
	let receipt: object = initial;
	const fixture = await mountPluginChrome({ activate() {} }, cards, {
		pathname: "/",
		prepareDom({ window }) {
			for (const method of ["scrollTo", "scrollIntoView"]) Object.defineProperty(window.HTMLElement.prototype, method, { value() {}, configurable: true });
		},
		catalogFetch: async () => Response.json({ plugins: [], directory: "fixture:/empty" }),
		async fetch(input, init) {
			const url = String(input), method = init?.method ?? "GET";
			if (url === "/api/settings" && method === "GET") return Response.json({ settings: { version: 1 } });
			if (url === "/api/models" && method === "GET") return Response.json({ providers: [], slots: {}, models: [] });
			if (url === "/api/dsh-workspace" && method === "GET") return Response.json({
				classroomSync: true, spaces: [{ id: "space", name: "Demo", root: "fixture:/root", output: "DSHLearn" }],
				courses: { a: { spaceId: "space" }, b: { spaceId: "space" }, c: { spaceId: "outside" } },
				flavor: { mode: "learn" }, tasks: [], approvals: [], permissions: [], traces: {}, creator: {},
			});
			if (url === "/api/dsh-workspace" && method === "POST") {
				const { action } = JSON.parse(String(init?.body));
				if (action === "sync-courses") return Response.json(await receipt);
				if (action === "retest-list") return Response.json({ items: [], selectable: [], counts: { pending: 0, skipped: 0, passed: 0 }, total: 0 });
			}
			unexpected.push(method + " " + url);
			throw new Error("Unexpected request");
		},
	});
	close = fixture.close;
	const get = (id: string, scope = "") => fixture.document.querySelector<HTMLElement>(scope + ' [data-testid="retest-' + id + '"]');
	const poll = async (result: object) => {
		receipt = result;
		await act(async () => { window.dispatchEvent(new window.Event("focus")); });
	};
	assert.match(get("pending-sync")?.textContent ?? "", /3 条/u);
	const partial = { ...initial, pendingRetests: {} };
	await poll(partial);
	assert.equal(Boolean(get("synced", "#a")), false);
	assert.match(get("pending-sync")?.textContent ?? "", /3 条/u);

	await poll({ ...partial, unavailableRetests: ["a", "c"] });
	assert.equal(Boolean(get("synced", "#a")), false);
	assert.match(get("sync-unavailable", "#a")?.textContent ?? "", /原文件已保留/u);
	assert.ok(get("synced", "#b"));
	assert.equal(Boolean(get("pending-sync")), false);
	assert.match(get("unavailable-sync")?.textContent ?? "", /1 门课/u);
	for (const id of ["check", "skip", "explanation"]) assert.ok(get(id, "#draft")?.hasAttribute("disabled"));
	assert.equal(drafts.get(draftKey)?.answer, "my draft");

	await poll({ ...partial, unavailable: 0 });
	assert.ok(get("synced", "#a"));
	assert.equal(Boolean(get("unavailable-sync")), false);
	assert.equal(get("check", "#draft")?.hasAttribute("disabled"), false);
	await poll({ versions: {}, added: 0, unavailable: 1 });
	assert.equal(Boolean(get("synced", "#a")), false);
	assert.ok(get("sync-unknown", "#a"));

	// A fresh save for b supersedes an in-flight poll without hiding a's warning.
	let finish!: (result: object) => void;
	await poll(new Promise<object>(resolve => { finish = resolve; }));
	await fixture.click(fixture.document.querySelector<HTMLElement>("#save")!);
	await act(async () => { finish({ ...partial, unavailableRetests: ["a"] }); });
	assert.ok(get("sync-unavailable", "#a"));
	assert.equal(Boolean(get("synced", "#b")), false);
	assert.match(get("course-pending", "#b")?.textContent ?? "", /1 条/u);
	assert.match(get("pending-sync")?.textContent ?? "", /1 条/u);
	await poll({ ...partial, unavailableRetests: [] });
	assert.ok(get("synced", "#a"));
	assert.ok(get("synced", "#b"));
	assert.equal(drafts.get(draftKey)?.answer, "my draft");
	// A deleted source still has its reserved binding and version.
	await poll({ ...partial, unavailableRetests: ["a"] });
	await poll({ ...partial, unavailable: 0, unavailableRetests: [], retiredRetests: ["a"] });
	assert.equal(Boolean(get("synced", "#a")), false);
	assert.equal(Boolean(get("unavailable-sync")), false);
	assert.match(get("sync-unavailable", "#a")?.textContent ?? "", /原课已删除/u);
	assert.ok(get("check", "#draft")?.hasAttribute("disabled"));
	assert.ok(get("synced", "#b"));
	await poll({ ...partial, unavailable: 0, unavailableRetests: [], retiredRetests: [] });
	assert.equal(Boolean(get("synced", "#a")), false);
	assert.equal(get("check", "#draft")?.hasAttribute("disabled"), false);
	assert.equal(drafts.get(draftKey)?.answer, "my draft");
	assert.deepEqual(unexpected, []);
});
