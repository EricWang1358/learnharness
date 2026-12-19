import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { WorkspaceTrace, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { CourseToolbar } = await import("../components/dsh/course-controls.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = prefix;

const trace = (callId: string, phase: WorkspaceTrace["phase"]): WorkspaceTrace => ({
	callId, phase, tool: "Fixture tool", text: "", timestamp: Date.parse("2026-12-18T00:00:00Z"),
});
const one = [trace("first", "start")];
const two = [trace("first", "update"), trace("second", "start"), trace("older", "end")];
const done = two.map(row => ({ ...row, phase: "end" as const }));

function HarnessControls() {
	const workspace = useWorkspace()!;
	return <>
		<button id="fixture-elsewhere" type="button">A separate focus target</button>
		<button id="fixture-reload" type="button" onClick={() => void workspace.reload()}>Refresh synthetic workspace</button>
	</>;
}

async function mount(t: TestContext, locale: "en" | "zh") {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const home = { id: "fixture-home", name: "Home fixture", root: "/no-real-fixtures/home", output: "/no-real-fixtures/home/out" };
	const other = { id: "fixture-other", name: "Other fixture", root: "/no-real-fixtures/other", output: "/no-real-fixtures/other/out" };
	const state: WorkspaceView = {
		spaces: [home, other], active: home.id, courses: { A: { spaceId: home.id, mode: "learn", permission: "read-only", notes: false } },
		tasks: [], approvals: [], traces: { A: one }, creator: {}, permissions: [], defaultPermissions: [], defaultPermission: "read-only",
		flavor: { mode: "learn", autoNotes: false },
	};
	const reads: string[] = [], unexpected: string[] = [], routes: string[] = [];
	const globals = {
		React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
		Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true, localStorage: { getItem: () => null, setItem() {} },
		fetch: async (input: RequestInfo | URL, options?: RequestInit) => {
			const method = options?.method ?? "GET", url = String(input);
			if (method !== "GET" || url !== "/api/dsh-workspace") {
				unexpected.push(method + " " + url);
				throw new Error("Only the synthetic overview read is allowed");
			}
			reads.push(url);
			return Response.json(state);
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
			for (const [k, value] of saved) {
				if (value) Object.defineProperty(globalThis, k, value);
				else Reflect.deleteProperty(globalThis, k);
			}
		}
		assert.deepEqual(unexpected, []);
		assert.deepEqual(routes, []);
	});
	const router = { bfcacheId: "tools-fixture", back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {},
		push(path: string) { routes.push(path); } };
	const connect = () => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/A"><ServerEventsProvider connect={connect}>
				<LanguageProvider initial={locale}><WorkspaceProvider>
					<CourseToolbar course="A" /><WorkspacePanel /><HarnessControls />
				</WorkspaceProvider></LanguageProvider>
			</ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	return {
		dom, host, reads,
		primary: () => host.querySelector<HTMLButtonElement>('[data-testid="dsh-tools"]')!,
		activeShortcut: () => host.querySelector<HTMLButtonElement>("button.ds-running"),
		elsewhere: () => host.querySelector<HTMLButtonElement>("#fixture-elsewhere")!,
		toolsPanel: () => host.querySelector('[data-testid="dsh-panel"]'),
		setTraces: (next: WorkspaceTrace[], changeOwner = false) => act(async () => {
			state.traces.A = next;
			if (changeOwner) state.active = other.id;
			host.querySelector<HTMLButtonElement>("#fixture-reload")!.click();
		}),
	};
}

for (const [lang, label, count] of [
	["en", "Tools and permissions", "Active tools: "],
	["zh", "工具调用与权限", "运行中的工具："],
] as const) {
	test("Tools retains a descriptive name, with the changing active count described separately (" + lang + ")", async t => {
		const f = await mount(t, lang);
		const button = f.primary();
		const described = () => f.dom.document.getElementById(button.getAttribute("aria-describedby") ?? "");
		assert.equal(button.getAttribute("aria-label"), label);
		assert.equal(described()?.textContent, count + "1");
		assert.equal(button.textContent, "1", "visible numeric badge is unchanged");
		await act(async () => button.focus());
		await f.setTraces(two);
		assert.equal(f.primary(), button);
		assert.equal(button.getAttribute("aria-label"), label);
		assert.equal(described()?.textContent, count + "2");
		assert.equal(button.textContent, "2", "completed trace is not counted");
		assert.equal(f.dom.document.activeElement, button);
		await f.setTraces(done);
		assert.equal(button.getAttribute("aria-label"), label);
		assert.equal(button.getAttribute("aria-describedby"), null);
		assert.equal(button.textContent, "");
		assert.equal(f.dom.document.activeElement, button);
	});
}

test("finishing the last trace moves focus only from the removed opener to the equivalent Tools button", async t => {
	const f = await mount(t, "en");
	const shortcut = f.activeShortcut();
	assert.ok(shortcut);
	await act(async () => { shortcut.focus(); shortcut.click(); });
	assert.ok(f.toolsPanel());
	assert.equal(f.dom.document.activeElement, shortcut);
	await f.setTraces(two);
	assert.equal(f.activeShortcut(), shortcut);
	assert.equal(f.dom.document.activeElement, shortcut);
	await f.setTraces(done);
	assert.equal(f.activeShortcut(), null);
	assert.ok(f.toolsPanel(), "a live change does not close or reopen Tools");
	assert.ok(f.dom.document.activeElement === f.primary(), "focus falls back to the same Tools action");
	assert.equal(f.reads.length, 3, "focus and panel controls do not perform any extra requests");
});

test("trace completion leaves unrelated focus alone and never restores the old workspace's opener into another scope", async t => {
	const f = await mount(t, "en");
	const other = f.elsewhere();
	await act(async () => other.focus());
	await f.setTraces(done);
	assert.equal(f.dom.document.activeElement, other);
	await f.setTraces(one);
	const shortcut = f.activeShortcut();
	assert.ok(shortcut);
	await act(async () => shortcut.focus());
	await f.setTraces(done, true);
	assert.equal(f.activeShortcut(), null);
	assert.notEqual(f.dom.document.activeElement, f.primary());
});
