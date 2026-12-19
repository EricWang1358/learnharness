import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import type { ChatListItem, WorkspaceView } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

function chat(id: string, title: string): ChatListItem {
	return { id, title, kind: "practice", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-03T12:00:00Z",
		messageCount: 2, phase: "teach", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false };
}
const first = chat("fixture-practice-one", "First practice lesson");
const second = chat("fixture-practice-two", "Second practice lesson");

async function mount(t: TestContext) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const { window, document } = dom;
	const memory = new Map<string, string>(), unexpected: string[] = [], pushes: string[] = [], refusals: string[] = [];
	const writes: { id: string; payload: unknown; resolve: (result: Response) => void }[] = [];
	const renamed: unknown[] = [];
	const workspace: WorkspaceView = {
		spaces: [{ id: "fixture", name: "Synthetic workspace", root: "/fixture-no-real-root", output: "/fixture-no-real-output" }],
		active: "fixture", courses: {
			[first.id]: { spaceId: "fixture", mode: "learn", permission: "read-only", notes: false },
			[second.id]: { spaceId: "fixture", mode: "learn", permission: "read-only", notes: false },
		},
		tasks: [], approvals: [], traces: {}, creator: {}, permissions: [], defaultPermissions: [], defaultPermission: "read-only",
		flavor: { mode: "learn", autoNotes: false },
	};
	const globals = {
		React, window, self: window, document, Event: window.Event, CustomEvent: window.CustomEvent, HTMLElement: window.HTMLElement,
		Element: window.Element, HTMLButtonElement: window.HTMLButtonElement, IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, CSS: { escape: (id: string) => id },
		location: new URL("http://fixture.invalid/"),
		localStorage: { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) },
		fetch: async (resource: RequestInfo | URL, init?: RequestInit) => {
			const path = String(resource), method = init?.method ?? "GET";
			if (method === "GET") {
				if (path === "/api/chats") return Response.json({ chats: [first, second] });
				if (path === "/api/dsh-workspace") return Response.json(workspace);
				if (path === "/api/graph/sources") return Response.json({ organization: { folders: [], placements: {} }, sources: [] });
				if (path === "/api/subscriptions") return Response.json({ native: [], chatgpt: {
					available: false, pending: false, allowBackgroundUse: false, activeId: null, accounts: [], error: null,
				} });
			}
			const seat = [first, second].find(c => path === "/api/chats/" + c.id);
			if (method === "PUT" && seat && typeof init?.body === "string") {
				const payload: unknown = JSON.parse(init.body);
				return new Promise<Response>(resolve => writes.push({ id: seat.id, payload, resolve }));
			}
			unexpected.push(method + " " + path);
			throw new Error("No other real or simulated endpoints allowed");
		},
	};
	const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	Object.defineProperty(document, "oninput", { configurable: true, value: null });
	Object.defineProperty(document, "compatMode", { configurable: true, value: "CSS1Compat" });
	const restore = installModalDom(dom);
	const element = window.HTMLElement.prototype, inputPrototype = window.HTMLInputElement.prototype;
	// Like a real HTML document, treat boolean attribute removal case-insensitively.
	const removeAttribute = element.removeAttribute;
	element.removeAttribute = function (name: string) { removeAttribute.call(this, name.toLowerCase()); };
	const shims = { scrollIntoView() {}, scrollHeight: 100, clientHeight: 100 };
	const geometry = Object.keys(shims).map(key => [key, Object.getOwnPropertyDescriptor(element, key)] as const);
	for (const [key, value] of Object.entries(shims)) Object.defineProperty(element, key, { configurable: true, value });
	const priorSelect = Object.getOwnPropertyDescriptor(inputPrototype, "select");
	Object.defineProperty(inputPrototype, "select", { configurable: true, value() {} });
	const { createRoot } = await import("react-dom/client");
	const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
	const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const { ServerEventsProvider } = await import("../components/server-events.tsx");
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { AppShell, SidebarProvider } = await import("../components/sidebar.tsx");
	if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = prefix;
	const root = createRoot(document.querySelector("#root")!);
	const onRenamed = (e: Event) => renamed.push((e as CustomEvent).detail);
	window.addEventListener("lh:chat-renamed", onRenamed);
	const originalError = console.error;
	console.error = (...args) => {
		if (args[0] === "rename failed:") refusals.push(String(args[1]));
		else originalError(...args);
	};
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			console.error = originalError;
			window.removeEventListener("lh:chat-renamed", onRenamed);
			element.removeAttribute = removeAttribute;
			if (priorSelect) Object.defineProperty(inputPrototype, "select", priorSelect);
			else Reflect.deleteProperty(inputPrototype, "select");
			for (const [key, descriptor] of geometry) {
				if (descriptor) Object.defineProperty(element, key, descriptor);
				else Reflect.deleteProperty(element, key);
			}
			restore();
			for (const [key, value] of previous) {
				if (value) Object.defineProperty(globalThis, key, value);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
		assert.deepEqual(unexpected, []);
		assert.deepEqual(pushes, []);
	});
	const router = { bfcacheId: "rename-fixture", back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {},
		push(path: string) { pushes.push(path); } };
	const connect = () => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<AppRouterContext.Provider value={router}><PathnameContext.Provider value="/">
			<ServerEventsProvider connect={connect}><LanguageProvider initial="en"><SidebarProvider>
				<AppShell><button type="button" id="fixture-elsewhere">Elsewhere</button></AppShell>
			</SidebarProvider></LanguageProvider></ServerEventsProvider>
		</PathnameContext.Provider></AppRouterContext.Provider>,
	));
	const row = (id: string) => document.querySelector<HTMLButtonElement>('[data-session-id="' + id + '"]');
	const input = () => document.querySelector<HTMLInputElement>('[data-testid="session-rename-input"]');
	const status = () => document.querySelector<HTMLElement>('[data-testid="sidebar-rename-status"]');
	const elsewhere = document.querySelector<HTMLButtonElement>("#fixture-elsewhere")!;
	return { row, input, status, writes, renamed, refusals, elsewhere, active: () => document.activeElement,
		async open(id: string) {
			const target = row(id);
			assert.ok(target);
			await act(async () => { target.dispatchEvent(new window.Event("contextmenu", { bubbles: true, cancelable: true })); });
			const action = document.querySelector<HTMLButtonElement>('[data-testid="ctx-rename"]');
			assert.ok(action);
			await act(async () => action.click());
			const field = input();
			assert.ok(field);
			return field;
		},
		type: (field: HTMLInputElement, value: string) => act(async () => {
			if (!field.hasAttribute("type")) field.setAttribute("type", "text");
			Object.getOwnPropertyDescriptor(inputPrototype, "value")!.set!.call(field, value);
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		}),
		blur: (field: HTMLInputElement) => act(async () => {
			elsewhere.focus();
			field.dispatchEvent(new window.Event("focusout", { bubbles: true }));
		}),
		key: (field: HTMLInputElement, key: string) => act(async () => {
			field.focus();
			field.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key }));
		}),
		reply: (index: number, status: number) => act(async () => {
			writes[index]!.resolve(Response.json(status === 200 ? { ok: true } : { error: "Synthetic refusal" }, { status }));
		}),
	};
}

test("a refused sidebar rename keeps the draft, reports the refusal, and retries only on explicit Enter", async t => {
	const f = await mount(t);
	const raw = "  Synthetic new title  ", title = raw.trim();
	const field = await f.open(first.id);
	await f.type(field, raw);
	await f.blur(field);
	assert.deepEqual(f.writes.map(request => [request.id, request.payload]), [[first.id, { title }]]);
	const pendingReadOnly = f.input()?.hasAttribute("readonly");
	const pendingStatus = f.status()?.textContent;
	if (f.input()) await f.blur(field);
	assert.equal(f.writes.length, 1, "another blur during the pending write is not a second save");
	await f.reply(0, 503);
	assert.equal(f.input() === field, true, "a failed save must keep the same editor and its draft");
	assert.equal(pendingReadOnly, true);
	assert.equal(pendingStatus, "Saving title…");
	assert.equal(field.value, raw);
	assert.equal(field.hasAttribute("readonly"), false);
	assert.equal(f.status()?.textContent, "Rename failed. Press Enter to try again.");
	assert.equal(f.status()?.getAttribute("role"), "status");
	assert.equal(f.active() === f.elsewhere, true, "a refused rename must not steal intentionally moved focus");
	assert.deepEqual(f.renamed, []);
	assert.equal(f.refusals.length, 1);

	await f.blur(field);
	assert.equal(f.writes.length, 1, "a blur after failure is not an automatic retry");
	await f.key(field, "Enter");
	assert.deepEqual(f.writes.map(request => request.payload), [{ title }, { title }]);
	await f.reply(1, 200);
	assert.equal(f.input(), null);
	assert.deepEqual(f.renamed, [{ id: first.id, title }]);
	assert.ok(f.row(first.id)?.textContent?.includes(title));
});

for (const status of [503, 200]) {
	test("a late sidebar rename receipt cannot replace another session's editor: " + status, async t => {
		const f = await mount(t);
		const firstTitle = "New title for first", secondDraft = "Still typing in second";
		const original = await f.open(first.id);
		await f.type(original, firstTitle);
		await f.blur(original);
		const newer = await f.open(second.id);
		await f.type(newer, secondDraft);
		await f.reply(0, status);
		assert.equal(f.input() === newer, true);
		assert.equal(newer.value, secondDraft);
		assert.equal(f.active() === newer, true);
		assert.equal(f.status()?.textContent ?? "", "");
		assert.equal(f.writes.length, 1);
		assert.deepEqual(f.renamed, status === 200 ? [{ id: first.id, title: firstTitle }] : []);
		assert.ok(f.row(first.id)?.textContent?.includes(status === 200 ? firstTitle : first.title));
		await f.key(newer, "Escape");
		assert.equal(f.input(), null);
		assert.equal(f.writes.length, 1);
	});
}
