import React, { act } from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { MasteryEntry, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
const { CourseToolbar, GraphScope } = await import("../components/dsh/course-controls.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = prefix;

const workspace: WorkspaceView = {
	spaces: [], courses: {}, tasks: [], approvals: [], traces: {}, creator: {},
	permissions: [], defaultPermissions: [], defaultPermission: "read-only", flavor: { mode: "learn", autoNotes: false },
};
const course = "synthetic-practice";
const time = (minute: number) => new Date(2026, 0, 2, 13, minute).getTime();
const evidence: MasteryEntry[] = [{
	id: "course/" + course, name: "Synthetic practice", sources: [],
	attempts: [
		{ course, time: time(6), correct: true, practice: "solved" },
		{ course, time: time(4), correct: true, practice: "solvedWithHints" },
		{ course, time: time(9), correct: null, practice: "movedOn" },
		{ course, time: time(2), correct: false, practice: "surrendered" },
		{ course, time: time(7), correct: true },
	],
}];

const localeCases = [
	["en", "en", "Practice history", "Learning evidence", ["Solved independently", "Solved with hints", "Skipped for now", "Not solved", "Correct"]],
	["zh", "zh-CN", "练习记录", "掌握证据", ["独立完成", "提示后完成", "暂时跳过", "未解决", "正确"]],
] as const;
for (const entry of ["practice", "graph"] as const) for (const [language, locale, opener, heading, labels] of localeCases) {
	test("learning evidence localizes dates and restores focus: " + entry + " / " + language, async t => {
		const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
		const reads: unknown[] = [], unexpected: string[] = [], routes: string[] = [];
		const globals = {
			React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
			Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true, localStorage: { getItem: () => null, setItem() {} },
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const method = init?.method ?? "GET", url = String(input);
				if (url === "/api/dsh-workspace" && method === "GET") {
					reads.push("overview");
					return Response.json(workspace);
				}
				const payload = typeof init?.body === "string" ? JSON.parse(init.body) as { action?: string } : null;
				if (url === "/api/dsh-workspace" && method === "POST" && payload?.action === "mastery") {
					reads.push(payload);
					return Response.json(evidence);
				}
				unexpected.push(method + " " + url);
				throw new Error("Only the synthetic workspace and evidence reads are allowed");
			},
		};
		const saved = Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
		for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
		const restore = installModalDom(dom);
		const { createRoot } = await import("react-dom/client");
		const host = dom.document.querySelector("#root")!;
		const root = createRoot(host);
		t.after(async () => {
			try { await act(async () => root.unmount()); }
			finally {
				restore();
				for (const [k, v] of saved) {
					if (v) Object.defineProperty(globalThis, k, v);
					else Reflect.deleteProperty(globalThis, k);
				}
			}
			assert.deepEqual(unexpected, []);
			assert.deepEqual(routes, []);
		});
		const router = { bfcacheId: "practice-history-fixture", back() {}, forward() {}, refresh() {}, prefetch() {},
			replace(path: string) { routes.push(path); }, push(path: string) { routes.push(path); } };
		const connect = () => ({ close() {}, onOpen() {}, onEvent() {} });
		await act(async () => root.render(
			<InteractionLayersProvider><AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value={entry === "graph" ? "/" : "/chat/new"}><ServerEventsProvider connect={connect}>
					<LanguageProvider initial={language}><WorkspaceProvider>{entry === "graph" ? <GraphScope /> : <CourseToolbar practice />}<WorkspacePanel /></WorkspaceProvider></LanguageProvider>
				</ServerEventsProvider></PathnameContext.Provider>
			</AppRouterContext.Provider></InteractionLayersProvider>,
		));
		const trigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(el => el.textContent === (entry === "graph" ? heading : opener));
		assert.ok(trigger);
		trigger.focus();
		await act(async () => trigger.click());
		assert.equal(dom.document.activeElement, trigger, "opening a non-modal panel does not steal focus");
		const panel = host.querySelector('[data-testid="dsh-panel"]');
		assert.equal(panel?.querySelector("h2")?.textContent, heading);
		const attempts = Array.from(panel!.querySelectorAll("button.ds-attempt"));
		assert.equal(attempts.length, labels.length);
		const dateFormat = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
		assert.deepEqual(attempts.map(attempt => {
			const timestamp = attempt.querySelector("time")?.textContent ?? "";
			return { outcome: attempt.textContent?.trimEnd().slice(0, -timestamp.length), timestamp };
		}), evidence[0]!.attempts.map((attempt, index) => ({ outcome: labels[index], timestamp: dateFormat.format(attempt.time) })));
		assert.deepEqual(reads, ["overview", { action: "mastery", space: "" }]);

		const closeSelector = '[data-testid="dsh-close-panel"]';
		const close = host.querySelector<HTMLButtonElement>(closeSelector)!;
		close.focus();
		await act(async () => close.click());
		assert.equal(host.querySelector('[data-testid="dsh-panel"]'), null);
		assert.equal(dom.document.activeElement, trigger, "closing from the panel restores focus to its actual opener");

		await act(async () => trigger.click());
		const secondClose = host.querySelector<HTMLButtonElement>(closeSelector)!;
		secondClose.focus();
		trigger.disabled = true;
		const unexpectedFocus = t.mock.method(trigger, "focus", () => {});
		await act(async () => secondClose.click());
		assert.equal(host.querySelector('[data-testid="dsh-panel"]'), null);
		assert.equal(unexpectedFocus.mock.callCount(), 0, "a disabled opener must not be focused");
	});
}
