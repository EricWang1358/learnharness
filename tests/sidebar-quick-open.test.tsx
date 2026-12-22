import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { ChatListItem, ServerEvents, WorkspaceView } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

const beforePrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { AppShell, SidebarProvider } = await import("../components/sidebar.tsx");
if (beforePrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = beforePrefix;

function lesson(id: string, title: string, date: string, kind: "teach" | "practice" = "teach"): ChatListItem {
	return { id, title, kind, createdAt: "2026-12-01T10:00:00Z", updatedAt: date, messageCount: 2, phase: "teach",
		pendingQuestion: false, pendingProblem: false, busy: false, compacting: false };
}
const a = lesson("fixture-a", "Lesson A: vectors", "2026-12-03T09:00:00Z");
const b = lesson("fixture-b", "Lesson B: limits", "2026-12-02T09:00:00Z", "practice");
const newerB = { ...b, updatedAt: "2026-12-04T09:00:00Z" };
const another = lesson("fixture-c", "Lesson C: logic", "2026-12-05T09:00:00Z");

async function mount(t: TestContext, locale: "en" | "zh" = "en") {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const routes: string[] = [], unexpected: string[] = [];
	const events = new Map<string, (payload: string) => void>();
	const storage = new Map<string, string>();
	const first = { id: "fixture-one", name: "First workspace", root: "/fake-one", output: "/fake-one/out" };
	const second = { id: "fixture-two", name: "Second workspace", root: "/fake-two", output: "/fake-two/out" };
	const state: WorkspaceView = {
		spaces: [first, second], active: first.id, flavor: { mode: "learn", autoNotes: false },
		defaultPermission: "read-only", permissions: [], defaultPermissions: [], tasks: [], approvals: [], traces: {}, creator: {},
		courses: {
			[a.id]: { spaceId: first.id, mode: "learn", permission: "read-only", notes: false },
			[b.id]: { spaceId: first.id, mode: "learn", permission: "read-only", notes: false },
			[another.id]: { spaceId: second.id, mode: "learn", permission: "read-only", notes: false },
		},
	};
	let chats = [a, b, another];
	const globals = {
		React, window: dom.window, self: dom.window, document: dom.document, Event: dom.window.Event,
		HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, HTMLButtonElement: dom.window.HTMLButtonElement,
		IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
		CSS: { escape: (id: string) => id },
		location: new URL("http://127.0.0.1:48125/"),
		localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
		fetch: async (resource: RequestInfo | URL, init?: RequestInit) => {
			const path = String(resource), method = init?.method ?? (resource instanceof Request ? resource.method : "GET");
			if (method === "GET") {
				if (path === "/api/dsh-workspace") return Response.json(state);
				if (path === "/api/chats") return Response.json({ chats });
				if (path === "/api/graph/sources") return Response.json({ organization: { folders: [], placements: {} }, sources: [] });
				if (path === "/api/subscriptions") return Response.json({ native: [], chatgpt: {
					available: false, pending: false, allowBackgroundUse: false, activeId: null, accounts: [], error: null,
				} });
			}
			unexpected.push(method + " " + path);
			return Response.json({ error: "No real or mutating routes in this fixture" }, { status: 503 });
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	const domCleanup = installModalDom(dom);
	const elementPrototype = dom.window.HTMLElement.prototype;
	const scrollShims = { scrollIntoView() {}, scrollHeight: 100, clientHeight: 100 };
	const scrollDescriptors = new Map(Object.keys(scrollShims).map(key => [key, Object.getOwnPropertyDescriptor(elementPrototype, key)]));
	for (const [key, value] of Object.entries(scrollShims)) Object.defineProperty(elementPrototype, key, { configurable: true, value });
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await new Promise<void>(resolve => setTimeout(resolve, 0));
		} finally {
			for (const [name, descriptor] of scrollDescriptors) {
				if (descriptor) Object.defineProperty(elementPrototype, name, descriptor);
				else Reflect.deleteProperty(elementPrototype, name);
			}
			domCleanup();
			for (const [name, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
		}
	});
	const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, replace() {}, async prefetch() {},
		push(path: string) { routes.push(path); } };
	const connect = (): NotifySource => ({ onOpen() {}, close() {}, onEvent: (name, cb) => { events.set(name, cb); } });
	await act(async () => root.render(
		<AppRouterContext.Provider value={router}><PathnameContext.Provider value="/">
			<ServerEventsProvider connect={connect}><LanguageProvider initial={locale}><SidebarProvider>
				<AppShell><p>Inert synthetic lesson body</p></AppShell>
			</SidebarProvider></LanguageProvider></ServerEventsProvider>
		</PathnameContext.Provider></AppRouterContext.Provider>,
	));
	const search = dom.document.querySelector<HTMLInputElement>('[data-testid="session-search"]')!;
	assert.ok(search);
	// LinkeDOM does not emit native focusout on blur; simulate the event
	// emitted to React without suggesting a browser focus result.
	search.blur = () => {
		dom.document.body.focus();
		search.dispatchEvent(new dom.window.Event("focusout", { bubbles: true }));
	};
	const order = () => [...dom.document.querySelectorAll('[data-testid="session-rows"] button[data-session-id]')].map(row => row.getAttribute("data-session-id"));
	const selected = () => dom.document.querySelector('[data-testid="session-row-kbd"]')?.getAttribute("data-session-id") ?? null;
	const key = (key: string, options: { isComposing?: boolean; keyCode?: number; ctrlKey?: boolean } = {}) => act(async () => {
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(event, { key, ...options });
		search.dispatchEvent(event);
	});
	const emit = <K extends keyof ServerEvents>(name: K, payload: ServerEvents[K]) => act(async () => {
		const event = events.get(name);
		assert.ok(event, name);
		event(JSON.stringify(payload));
		// Production listeners debounce authoritative snapshots by 250ms.
		await new Promise<void>(resolve => setTimeout(resolve, 260));
	});
	const click = (selector: string) => act(async () => {
		const target = dom.document.querySelector<HTMLElement>(selector);
		assert.ok(target, selector);
		target.click();
	});
	const focusSearch = () => act(async () => { search.focus(); });
	await focusSearch();
	return { routes, unexpected, order, selected, key, click, focusSearch, status: () => dom.document.querySelector<HTMLElement>('[data-testid="session-search-selection"]'), focused: () => dom.document.activeElement === search,
		turnSettled: () => { chats = [a, newerB, another]; return emit("turn-settled", { chatId: b.id }); },
		removeA: () => { chats = [b, another]; return emit("chats-changed", {}); },
		removeVisibleSessions: () => { chats = [another]; return emit("chats-changed", {}); },
		changeSpace: (id: string) => { state.active = id; return emit("workspace-changed", {}); },
	};
}

test("sidebar quick-open keeps the chosen lesson when a live completion reorders rows", async t => {
	const f = await mount(t);
	assert.deepEqual(f.order(), [a.id, b.id]);
	await f.key("ArrowDown");
	assert.equal(f.selected(), a.id);
	await f.turnSettled();
	assert.deepEqual(f.order(), [b.id, a.id]);
	assert.equal(f.selected(), a.id, "the row identity, not its old ordinal, stays selected");
	assert.equal(f.focused(), true);
	await f.key("Enter");
	assert.deepEqual(f.routes, ["/chat/" + a.id]);
	assert.deepEqual(f.unexpected, []);
});

test("sidebar quick-open refuses to substitute a disappeared selection until a fresh arrow key", async t => {
	const f = await mount(t);
	await f.key("ArrowDown");
	assert.equal(f.selected(), a.id);
	await f.removeA();
	assert.deepEqual(f.order(), [b.id]);
	assert.equal(f.selected(), null);
	const status = f.status();
	assert.ok(status);
	assert.equal(status.textContent, "", "a passive refresh must not announce recovery");
	assert.equal(status.classList.contains("sr-only"), true);
	await f.key("Enter", { isComposing: true });
	assert.equal(status.textContent, "", "IME Enter is not a recovery action");
	await f.key("Enter");
	await f.key("Enter");
	assert.equal(f.status(), status, "the existing status is still the only keyboard cue");
	assert.equal(status.textContent, "Selection unavailable. Use ↑/↓.");
	assert.equal(status.classList.contains("sr-only"), false);
	assert.ok(status.nextElementSibling?.querySelector('[data-testid="session-list"]'));
	assert.deepEqual(f.routes, []);
	assert.equal(f.focused(), true);
	await f.key("ArrowUp");
	assert.equal(f.selected(), b.id);
	assert.equal(status.textContent, "Keyboard selection: Lesson B: limits");
	assert.equal(status.classList.contains("sr-only"), true);
	await f.key("Enter");
	assert.deepEqual(f.routes, ["/chat/" + b.id]);
	assert.deepEqual(f.unexpected, []);
});

test("quick-open keeps first-match and wrapping, and resets explicit selection on kind or workspace change", async t => {
	const f = await mount(t);
	await f.key("ArrowUp");
	assert.equal(f.selected(), b.id);
	await f.key("ArrowDown");
	assert.equal(f.selected(), a.id);
	await f.click('[data-testid="kind-filter-practice"]');
	assert.deepEqual(f.order(), [b.id]);
	assert.equal(f.selected(), null);
	await f.focusSearch();
	await f.key("Enter");
	assert.deepEqual(f.routes, ["/chat/" + b.id]);
	await f.click('[data-testid="kind-filter-all"]');
	await f.focusSearch();
	await f.key("ArrowDown");
	assert.equal(f.selected(), a.id);
	await f.changeSpace("fixture-two");
	assert.equal(f.selected(), null);
	assert.deepEqual(f.order(), [another.id]);
	await f.changeSpace("fixture-one");
	assert.equal(f.selected(), null, "returning to the first workspace must not resurrect an old selection");
	assert.deepEqual(f.order(), [a.id, b.id]);
	await f.key("Enter");
	assert.deepEqual(f.routes, ["/chat/" + b.id, "/chat/" + a.id]);
	assert.deepEqual(f.unexpected, []);
});

test("composing keys do not confirm or abandon sidebar selection, and pointer activation is unchanged", async t => {
	const f = await mount(t);
	await f.key("ArrowDown");
	await f.key("ArrowDown", { isComposing: true });
	await f.key("Enter", { isComposing: true });
	await f.key("Enter", { keyCode: 229 });
	await f.key("Escape", { isComposing: true });
	assert.equal(f.selected(), a.id);
	assert.equal(f.focused(), true);
	assert.deepEqual(f.routes, []);
	await f.click('[data-session-id="fixture-b"]');
	assert.deepEqual(f.routes, ["/chat/" + b.id]);
	assert.equal(f.selected(), null);
	assert.deepEqual(f.unexpected, []);
});

test("quick-open exposes the exact keyboard pick and clears retired feedback without opening a session", async t => {
	const f = await mount(t);
	await f.key("ArrowDown");
	assert.equal(f.selected(), a.id);
	assert.equal(f.focused(), true);
	const status = f.status();
	assert.ok(status, "a stable live region identifies the visually selected session while focus remains in search");
	assert.equal(status.getAttribute("role"), "status");
	assert.equal(status.textContent, "Keyboard selection: Lesson A: vectors");
	await f.turnSettled();
	assert.equal(f.status(), status);
	assert.equal(status.textContent, "Keyboard selection: Lesson A: vectors", "reordering does not change the announced selection");
	await f.removeA();
	assert.equal(status.textContent, "");
	await f.key("Enter");
	assert.deepEqual(f.routes, [], "the disappeared pick must not actuate the fallback");
	assert.equal(f.focused(), true);
	await f.key("ArrowUp");
	assert.equal(status.textContent, "Keyboard selection: Lesson B: limits");
	await f.key("Enter");
	assert.equal(status.textContent, "");
	assert.deepEqual(f.routes, ["/chat/" + b.id]);
	assert.deepEqual(f.unexpected, []);
});

test("quick-open keyboard feedback is localized and clears when leaving search", async t => {
	const f = await mount(t, "zh");
	const status = f.status();
	assert.ok(status);
	assert.equal(status.textContent, "", "focus alone announces no selection");
	await f.key("ArrowDown");
	assert.equal(status.textContent, "键盘选中：Lesson A: vectors");
	await f.removeA();
	assert.equal(status.textContent, "");
	await f.key("Enter");
	assert.equal(status.textContent, "当前选择不可用，按 ↑/↓ 重选。");
	assert.equal(f.focused(), true);
	await f.key("Escape");
	assert.equal(status.textContent, "", "Escape clears the recovery cue without opening another result");
	await f.focusSearch();
	assert.equal(status.textContent, "", "refocusing does not resurrect the prompt");
	assert.deepEqual(f.routes, []);
	assert.deepEqual(f.unexpected, []);
});

test("Quick Open recovery is retired when results empty or the exact selection becomes available again", async t => {
	const f = await mount(t);
	const status = f.status();
	assert.ok(status);
	await f.key("ArrowDown");
	await f.removeA();
	await f.key("Enter");
	assert.match(status.textContent ?? "", /^Selection unavailable/);
	await f.removeVisibleSessions();
	assert.deepEqual(f.order(), []);
	assert.equal(status.textContent, "");
	await f.key("Enter");
	assert.equal(status.textContent, "", "the empty-list path does not show recovery");
	await f.removeA();
	assert.deepEqual(f.order(), [b.id]);
	assert.equal(status.textContent, "", "a new snapshot does not resurrect the dismissed cue");
	await f.key("Enter");
	assert.match(status.textContent ?? "", /^Selection unavailable/);
	await f.turnSettled();
	assert.equal(f.selected(), a.id, "the same ID is still the deliberate keyboard selection");
	assert.equal(status.textContent, "");
	assert.equal(f.focused(), true);
	assert.deepEqual(f.routes, []);
	await f.key("Enter");
	assert.deepEqual(f.routes, ["/chat/" + a.id]);
	assert.deepEqual(f.unexpected, []);
});
