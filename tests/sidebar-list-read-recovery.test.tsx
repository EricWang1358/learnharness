import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import type { NotifySource } from "../components/server-events.tsx";
import type { ChatListItem, WorkspaceView } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

function lesson(id: string, title: string, kind: "teach" | "practice" = "teach"): ChatListItem {
	return { id, title, kind, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-03T12:00:00Z", messageCount: 2,
		phase: "teach", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false };
}
const vectors = lesson("fixture-vectors", "Vectors examples");
const limits = lesson("fixture-limits", "Limits practice", "practice");
const newLocal = lesson("fixture-post-delete", "Post-delete lesson");
const remote = lesson("fixture-remote", "Limits outside the visible workspace", "practice");

type FolderFixture = { reads: number; posts: unknown[]; response: PromiseWithResolvers<Response>; accepted: boolean; parentId?: string };
async function mount(t: TestContext, language: "zh" | "en" = "en", folder?: FolderFixture) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const local = new Map<string, string>(), routes: string[] = [], unexpected: string[] = [];
	const reads: Array<{ answer: (result: Response) => void; reject: (error: Error) => void }> = [];
	const deletes: Array<(result: Response) => void> = [];
	const events = new Map<string, (data: string) => void>();
	const spaces = [{ id: "fixture-a", name: "First workspace", root: "/fixture-not-real-a", output: "/fixture-not-real-a/out" },
		{ id: "fixture-b", name: "Second workspace", root: "/fixture-not-real-b", output: "/fixture-not-real-b/out" }];
	const ws: WorkspaceView = { spaces, active: "fixture-a", flavor: { mode: "learn", autoNotes: false },
		defaultPermission: "read-only", permissions: [], defaultPermissions: [], tasks: [], approvals: [], traces: {}, creator: {},
		courses: {
			[vectors.id]: { spaceId: "fixture-a", mode: "learn", permission: "read-only", notes: false },
			[limits.id]: { spaceId: "fixture-a", mode: "learn", permission: "read-only", notes: false },
			[newLocal.id]: { spaceId: "fixture-a", mode: "learn", permission: "read-only", notes: false },
			[remote.id]: { spaceId: "fixture-b", mode: "learn", permission: "read-only", notes: false },
		} };
	const globals = {
		React, window: dom.window, self: dom.window, document: dom.document, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, HTMLButtonElement: dom.window.HTMLButtonElement,
		IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, CSS: { escape: (id: string) => id },
		location: new URL("http://fixture.invalid/"), localStorage: { getItem: (key: string) => local.get(key) ?? null,
			setItem: (key: string, value: string) => local.set(key, value) },
		fetch: async (resource: RequestInfo | URL, init?: RequestInit) => {
			const path = String(resource), method = init?.method ?? "GET";
			if (method === "GET") {
				if (path === "/api/chats") return new Promise<Response>((answer, reject) => reads.push({ answer, reject }));
				if (path === "/api/chats/" + vectors.id + "?view=coverage") return Response.json({ coverage: null });
				if (path === "/api/dsh-workspace") return Response.json(ws);
				if (path === "/api/graph/sources") {
					if (folder) folder.reads++;
					const folders = [];
					if (folder?.parentId) folders.push({ id: folder.parentId, name: "Parent", parentId: null, createdAt: "2026-01-01" });
					if (folder?.accepted) folders.push({ id: "fixture-root-A", name: "Root A", parentId: folder.parentId ?? null, createdAt: "2026-01-01" });
					return Response.json({ organization: { version: 1, folders, placements: {} }, sources: [] });
				}
				if (path === "/api/subscriptions") return Response.json({ native: [], chatgpt: {
					available: false, pending: false, allowBackgroundUse: false, activeId: null, accounts: [], error: null,
				} });
			}
			if (folder && method === "POST" && path === "/api/graph/sources") {
				assert.equal(folder.posts.length, 0);
				const action = JSON.parse(String(init?.body));
				assert.deepEqual(action, { action: "create-folder", name: "Root A", parentId: folder.parentId ?? null });
				folder.posts.push(action);
				return folder.response.promise;
			}
			if (method === "DELETE" && path === "/api/chats/" + vectors.id + "?mode=preserve-graph") {
				return new Promise<Response>(resolve => deletes.push(resolve));
			}
			unexpected.push(method + " " + path);
			throw new Error("Unexpected synthetic route");
		},
	};
	const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	Object.defineProperty(dom.document, "compatMode", { configurable: true, value: "CSS1Compat" });
	const restore = installModalDom(dom);
	const inputs = dom.window.HTMLInputElement.prototype;
	const selectDescriptor = Object.getOwnPropertyDescriptor(inputs, "select");
	if (folder) Object.defineProperty(inputs, "select", { configurable: true, value() {} });
	const { createRoot } = await import("react-dom/client");
	const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
	const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
	const { ServerEventsProvider } = await import("../components/server-events.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const oldPrefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { AppShell, SidebarProvider } = await import("../components/sidebar.tsx");
	if (oldPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = oldPrefix;
	const elements = dom.window.HTMLElement.prototype;
	const shims = { scrollIntoView() {}, scrollHeight: 100, clientHeight: 100 };
	const descriptors = new Map(Object.keys(shims).map(key => [key, Object.getOwnPropertyDescriptor(elements, key)]));
	for (const [key, value] of Object.entries(shims)) Object.defineProperty(elements, key, { configurable: true, value });
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			for (const [key, descriptor] of descriptors) {
				if (descriptor) Object.defineProperty(elements, key, descriptor);
				else Reflect.deleteProperty(elements, key);
			}
			if (folder) {
				if (selectDescriptor) Object.defineProperty(inputs, "select", selectDescriptor);
				else Reflect.deleteProperty(inputs, "select");
			}
			restore();
			for (const [key, descriptor] of previous) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, replace() {}, async prefetch() {},
		push(path: string) { routes.push(path); } };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent(name, cb) { events.set(name, cb); } });
	await act(async () => root.render(
		<AppRouterContext.Provider value={router}><PathnameContext.Provider value="/">
			<ServerEventsProvider connect={connect}><LanguageProvider initial={language}><SidebarProvider>
				<AppShell><p>Synthetic body only</p></AppShell>
			</SidebarProvider></LanguageProvider></ServerEventsProvider>
		</PathnameContext.Provider></AppRouterContext.Provider>,
	));
	const list = dom.document.querySelector<HTMLElement>('[data-testid="session-list"]')!;
	const search = dom.document.querySelector<HTMLInputElement>('[data-testid="session-search"]')!;
	const retry = () => list.querySelector<HTMLButtonElement>('[data-testid="sidebar-list-retry"]');
	const status = () => list.querySelector<HTMLElement>('[data-testid="sidebar-list-status"]');
	const ids = () => [...list.querySelectorAll<HTMLElement>('[data-session-id]')].map(row => row.getAttribute("data-session-id"));
	const focus = (el: HTMLElement) => act(async () => { el.focus(); });
	const click = (selector: string) => act(async () => { dom.document.querySelector<HTMLElement>(selector)!.click(); });
	const selectSearch = (value: string) => act(async () => {
		if (!search.hasAttribute("type")) search.setAttribute("type", "text");
		Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(search, value);
		search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
	const key = (key: string) => act(async () => {
		search.dispatchEvent(Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key }));
	});
	const refresh = () => act(async () => {
		dom.window.dispatchEvent(new dom.window.CustomEvent("lh:turn-state", { detail: { id: vectors.id, running: false } }));
	});
	const answer = (i: number, response: Response) => act(async () => { reads[i]!.answer(response); });
	const reject = (i: number) => act(async () => { reads[i]!.reject(new Error("Synthetic connection refusal")); });
	const context = (id: string) => act(async () => {
		const row = list.querySelector<HTMLElement>('[data-session-id="' + id + '"]');
		assert.ok(row);
		row.dispatchEvent(new dom.window.Event("contextmenu", { bubbles: true, cancelable: true }));
	});
	const deletionNotice = () => act(async () => {
		const listener = events.get("chats-changed");
		assert.ok(listener);
		listener(JSON.stringify({}));
		await new Promise(resolve => setTimeout(resolve, 265)); // existing 250ms debounce
	});
	return { dom, context, deletionNotice, deletes, query: (selector: string) => dom.document.querySelector<HTMLElement>(selector), reads, status, retry, ids, list, search, focus, click, selectSearch, key, refresh, answer, reject, routes, unexpected,
		active: () => dom.document.activeElement,
		selected: () => list.querySelector('[data-testid="session-row-kbd"]')?.getAttribute("data-session-id"),
	};
}

test("initial session list errors are not empty and a repeated, focusable retry is one GET", async t => {
	const f = await mount(t);
	const node = f.status();
	assert.equal(f.reads.length, 1);
	assert.ok(node, "the sidebar must own an initial read status");
	assert.equal(node.getAttribute("role"), "status");
	assert.equal(node.getAttribute("aria-atomic"), "true");
	assert.equal(node.textContent, "Loading…");
	await f.answer(0, Response.json({ chats: [] }, { status: 503 }));
	assert.equal(f.status(), node);
	assert.equal(node.textContent, "Could not load the session list.");
	assert.doesNotMatch(f.list.textContent!, /No lessons yet/);
	const retry = f.retry()!;
	assert.ok(retry);
	assert.equal(retry.getAttribute("aria-describedby"), node.id);
	await f.focus(retry);
	await act(async () => { retry.click(); retry.click(); });
	await f.refresh(); // The existing event read coalesces with the explicit one.
	assert.equal(f.reads.length, 2);
	assert.equal(f.retry(), retry);
	assert.equal(f.active(), retry);
	assert.equal(retry.getAttribute("aria-disabled"), "true");
	assert.equal(node.textContent, "Retrying…");
	await f.reject(1);
	assert.equal(f.retry(), retry);
	assert.equal(retry.getAttribute("aria-disabled"), null);
	assert.equal(f.active(), retry);
	assert.equal(node.textContent, "Could not load the session list.");
	await act(async () => { retry.click(); });
	assert.equal(f.reads.length, 3);
	await f.answer(2, Response.json({ chats: [] }));
	assert.equal(f.retry(), null);
	assert.equal(f.status(), node);
	assert.equal(node.textContent, "Session list loaded.");
	assert.match(f.list.textContent!, /No lessons yet/);
	assert.equal(f.active(), f.search);
	assert.deepEqual(f.routes, []);
	assert.deepEqual(f.unexpected, []);
});

test("refused or malformed refresh keeps last valid scoped rows, filters, selection and moved focus", async t => {
	const f = await mount(t, "zh");
	await f.answer(0, Response.json({ chats: [vectors, limits, remote] }));
	assert.equal(f.ids().includes(remote.id), false);
	await f.click('[data-testid="kind-filter-practice"]');
	await f.focus(f.search);
	await f.selectSearch("limits");
	assert.deepEqual(f.ids(), [limits.id]);
	await f.key("ArrowDown");
	assert.equal(f.selected(), limits.id);

	await f.refresh();
	await f.answer(1, Response.json({ chats: [null] }));
	assert.deepEqual(f.ids(), [limits.id]);
	assert.equal(f.selected(), limits.id);
	assert.equal(f.active(), f.search);
	assert.equal(f.status()!.textContent, "无法刷新课程列表，当前显示上次加载的内容。");

	await f.focus(f.retry()!);
	await act(async () => f.retry()!.click());
	assert.equal(f.status()!.textContent, "正在重试…");
	await f.focus(f.search); // Do not take focus from a newer deliberate move.
	await f.answer(2, Response.json({ chats: [vectors, { ...limits, title: "Limits revised" }, remote] }));
	assert.equal(f.retry(), null);
	assert.deepEqual(f.ids(), [limits.id]);
	assert.equal(f.selected(), limits.id);
	assert.equal(f.search.value, "limits");
	assert.equal(f.active(), f.search);
	assert.match(f.list.textContent!, /Limits revised/);
	assert.deepEqual(f.routes, []);
	assert.deepEqual(f.unexpected, []);
});


test("sidebar keeps the chosen lesson from a refused refresh through successful reordered Retry", async t => {
	const f = await mount(t);
	const a = { ...vectors, updatedAt: "2026-12-04T12:00:00Z" };
	const b = { ...limits, updatedAt: "2026-12-02T12:00:00Z" };
	await f.answer(0, Response.json({ chats: [a, b] }));
	assert.deepEqual(f.ids(), [a.id, b.id]);
	// LinkeDOM lacks native blur; the stub only models leaving this search.
	f.search.blur = () => f.search.ownerDocument.body.focus();
	await f.focus(f.search);
	await f.key("ArrowDown");
	assert.equal(f.selected(), a.id);
	await f.refresh();
	await f.answer(1, Response.json({ error: "Synthetic refresh refusal" }, { status: 503 }));
	assert.deepEqual(f.ids(), [a.id, b.id]);
	assert.equal(f.selected(), a.id);
	assert.equal(f.active(), f.search);

	const retry = f.retry();
	assert.ok(retry);
	await f.focus(retry);
	await act(async () => retry.click());
	await f.answer(2, Response.json({ chats: [{ ...b, updatedAt: "2026-12-05T12:00:00Z" }, a] }));
	assert.deepEqual(f.ids(), [b.id, a.id]);
	assert.equal(f.selected(), a.id, "the visual reorder does not transfer the learner's intent");
	assert.equal(f.active(), f.search);
	await f.key("Enter");
	assert.deepEqual(f.routes, ["/chat/" + a.id]);
	assert.equal(f.reads.length, 3);
	assert.deepEqual(f.unexpected, []);
});

test("established deletion stays removed when the earlier mounted sidebar list finally responds", async t => {
	const f = await mount(t);
	const before = [vectors, limits, remote];
	await f.answer(0, Response.json({ chats: before }));
	assert.deepEqual(f.ids(), [limits.id, vectors.id]);
	await f.refresh();
	assert.equal(f.reads.length, 2, "an older list request is in flight");
	const open = async () => { await f.context(vectors.id); await f.click('[data-testid="ctx-delete"]'); };
	const dialog = () => f.query('[data-testid="delete-session-dialog"]');
	await open();
	assert.ok(dialog());
	await f.click('[data-testid="delete-cancel"]');
	assert.equal(dialog(), null);
	assert.equal(f.deletes.length, 0);
	assert.deepEqual(f.ids(), [limits.id, vectors.id]);
	await open();
	await f.click('[data-testid="delete-confirm"]');
	assert.equal(f.deletes.length, 1);
	await act(async () => f.deletes[0]!(Response.json({ code: "jobs_running", error: "Synthetic deletion refused." }, { status: 409 })));
	assert.match(f.query('[data-testid="delete-failure"]')?.textContent ?? "", /Synthetic deletion refused/);
	assert.ok(dialog());
	assert.deepEqual(f.ids(), [limits.id, vectors.id], "a refused explicit deletion leaves both rows");
	await f.click('[data-testid="delete-retry"]');
	assert.equal(f.deletes.length, 2);
	const after = [limits, newLocal, remote];
	await act(async () => f.deletes[1]!(Response.json({ ok: true, graphRevision: 1 })));
	assert.equal(dialog(), null);
	assert.deepEqual(f.ids(), [limits.id], "acknowledged delete immediately removes only its own row");
	await f.deletionNotice();
	assert.equal(f.reads.length, 2, "existing event coalescing issues no request while older read is pending");
	assert.deepEqual(f.routes, []);
	assert.deepEqual(f.unexpected, []);
	await f.answer(1, Response.json({ chats: [vectors, { ...limits, title: "Limits updated in snapshot" }, remote] }));
	assert.match(f.list.textContent ?? "", /Limits updated in snapshot/, "unrelated older-snapshot row contents still pass through");
	assert.deepEqual(f.ids(), [limits.id], "an earlier local list result cannot revive the confirmed deleted row");
	assert.equal(f.reads.length, 2, "no extra automatic request");
	await f.refresh();
	assert.equal(f.reads.length, 3);
	await f.answer(2, Response.json({ chats: after }));
	assert.deepEqual(f.ids(), [limits.id, newLocal.id], "ordinary new canonical list is accepted without a lasting mask");
	assert.equal(f.deletes.length, 2, "no additional mutation");
	assert.deepEqual(f.unexpected, []);
});

for (const mode of ["accepted", "refused"] as const) {
	test("root folder create older " + mode + " response and a reopened root draft", async t => {
		const folder: FolderFixture = { reads: 0, posts: [], response: Promise.withResolvers<Response>(), accepted: false };
		const f = await mount(t, "en", folder);
		await f.answer(0, Response.json({ chats: [vectors] }));
		const creator = () => f.dom.document.querySelector<HTMLInputElement>('[data-testid="sidebar-new-folder-row"] input');
		const change = (input: HTMLInputElement, value: string) => act(async () => {
			if (!input.hasAttribute("type")) input.setAttribute("type", "text");
			Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
			input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
			assert.equal(input.value, value);
		});
		const key = (input: HTMLInputElement, key: string) => act(async () => {
			input.dispatchEvent(Object.assign(new f.dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key }));
		});
		assert.equal(folder.reads, 1);
		await f.click('[data-testid="sidebar-add-folder"]');
		const first = creator();
		assert.ok(first && f.active() === first);
		await change(first, "Root A");
		await key(first, "Enter");
		assert.equal(folder.posts.length, 1);
		await key(first, "Escape");
		assert.equal(creator(), null);
		await f.click('[data-testid="sidebar-add-folder"]');
		const second = creator();
		assert.ok(second && second !== first && f.active() === second);
		await change(second, "Root B unsent");
		assert.equal(f.active(), second);
		assert.equal(folder.posts.length, 1, "the new draft was not submitted");
		folder.accepted = mode === "accepted";
		await act(async () => folder.response.resolve(folder.accepted
			? Response.json({ createdFolderId: "fixture-root-A" })
			: Response.json({ error: "Synthetic root creation refusal" }, { status: 503 })));
		assert.deepEqual(f.unexpected, []);
		assert.deepEqual(f.routes, []);
		assert.equal(folder.posts.length, 1);
		assert.equal(folder.reads, folder.accepted ? 2 : 1);
		assert.equal(Boolean(f.query('[data-testid="sidebar-folder-fixture-root-A"]')), folder.accepted,
			"only the old accepted create appears from the authoritative GET");
		if (!folder.accepted) assert.match(f.dom.document.body.textContent ?? "", /Synthetic root creation refusal/);
		assert.ok(creator() === second && second.isConnected, "an older root operation must not unmount the new draft");
		assert.equal(second.value, "Root B unsent");
		assert.equal(f.active(), second);
	});
}

for (const scenario of ["root replacement", "collapse and expand", "accept while collapsed", "edit", "retype", "unchanged"]) test(`nested sidebar create acceptance: ${scenario}`, async t => {
	const folder: FolderFixture = { reads: 0, posts: [], response: Promise.withResolvers<Response>(), accepted: false, parentId: "fixture-parent" };
	const f = await mount(t, "en", folder);
	await f.answer(0, Response.json({ chats: [vectors] }));
	const creator = () => f.dom.document.querySelector<HTMLInputElement>('[data-testid="sidebar-new-folder-row"] input');
	const parent = f.query('[data-testid="sidebar-folder-fixture-parent"]');
	assert.ok(parent);
	await act(async () => parent.dispatchEvent(new f.dom.window.Event("contextmenu", { bubbles: true, cancelable: true })));
	await f.click('[data-testid="folder-ctx-new-subfolder"]');
	const first = creator();
	assert.ok(first && f.active() === first);
	const change = (input: HTMLInputElement, value: string) => act(async () => {
		if (!input.hasAttribute("type")) input.setAttribute("type", "text");
		Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
		assert.equal(input.value, value);
	});
	const key = (input: HTMLInputElement, key: string) => act(async () => {
		input.dispatchEvent(Object.assign(new f.dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key }));
	});
	await change(first, "Root A");
	await key(first, "Enter");
	assert.deepEqual(folder.posts, [{ action: "create-folder", name: "Root A", parentId: "fixture-parent" }]);
	let second: HTMLInputElement | null = null;
	if (scenario === "accept while collapsed") {
		await f.click('[data-testid="sidebar-folder-fixture-parent"]');
		assert.equal(creator(), null);
	} else if (scenario === "root replacement" || scenario === "collapse and expand") {
		if (scenario === "root replacement") await key(first, "Escape");
		else await f.click('[data-testid="sidebar-folder-fixture-parent"]');
		assert.equal(creator(), null);
		await f.click(scenario === "root replacement" ? '[data-testid="sidebar-add-folder"]' : '[data-testid="sidebar-folder-fixture-parent"]');
		second = creator();
		assert.ok(second && second !== first && f.active() === second);
	} else if (scenario !== "unchanged") second = first;
	if (second) {
		await change(second, "Root B unsent");
		if (scenario === "retype") await change(second, "Root A");
	}
	folder.accepted = true;
	await act(async () => folder.response.resolve(Response.json({ createdFolderId: "fixture-root-A" })));
	if (scenario === "accept while collapsed") {
		await f.click('[data-testid="sidebar-folder-fixture-parent"]');
		assert.ok(!creator(), "an accepted hidden editor must not reopen and steal focus");
	}
	assert.ok(f.query('[data-testid="sidebar-folder-branch-fixture-parent"] [data-testid="sidebar-folder-fixture-root-A"]'));
	assert.equal(folder.reads, 2);
	assert.equal(folder.posts.length, 1);
	assert.deepEqual(f.unexpected, []);
	assert.deepEqual(f.routes, []);
	if (scenario === "unchanged" || scenario === "accept while collapsed") {
		assert.equal(creator(), null, "the current nested editor closes after its canonical folder shows");
		return;
	}
	assert.ok(second && creator() === second && second.isConnected, "an older nested create must not unmount the new draft");
	assert.equal(second.value, scenario === "retype" ? "Root A" : "Root B unsent");
	assert.equal(f.active(), second);
});
