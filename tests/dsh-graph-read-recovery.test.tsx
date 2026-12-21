import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { GraphNode, GraphSnapshot } from "../src/core/index.ts";
import { graphSnapshot } from "../src/core/graph.ts";
import { installModalDom } from "./modal-dom.ts";

const previousPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { GraphView } = await import("../components/graph-view.tsx");
const { GraphCanvasRenderer } = await import("../components/graph-canvas.ts");
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

const empty: GraphSnapshot = {
	nodes: [], propositions: [], edges: [], logicalEdges: [], impLinks: [], chains: [],
	sessions: {}, fileSources: {}, nodeSessions: {}, clusters: [],
};
const node: GraphNode = { id: "n_fixture", name: "Fixture node", statement: "A fixture", aliases: [], createdAt: "2026-01-01", provenance: [] };
const populated: GraphSnapshot = {
	...empty, nodes: [node], propositions: [node], positions: { [node.id]: { x: 10, y: 20 } },
};
const refuse = () => Response.json({ error: "Synthetic refusal" }, { status: 503 });
const connect = () => ({ close() {}, onOpen() {}, onEvent() {} });
const spaces = [
	{ id: "fixture/a", name: "Fixture A", root: "fixture:/a" },
	{ id: "fixture-b", name: "Fixture B", root: "fixture:/b" },
];

function ScopeProbe() {
	const { setGraphSpace } = useWorkspace()!;
	return <>{spaces.map(s => <button type="button" data-testid={s.id} key={s.id} onClick={() => setGraphSpace(s.id)}>{s.name}</button>)}</>;
}

async function mount(t: TestContext, locale: "en" | "zh", route?: (path: string, init?: RequestInit) => Response | undefined) {
	type SelectionCallbacks = { onSelect(id: string, pos: { x: number; y: number }): void };
	let callbacks: SelectionCallbacks | undefined;
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const requests: Array<{ path: string; resolve(response: Response): void }> = [];
	const unexpected: string[] = [];
	const get = <E extends HTMLElement = HTMLElement>(id: string) =>
		dom.document.querySelector<E>('[data-testid="' + id + '"]');
	const globals = {
		React, window: dom.window, self: dom.window, document: dom.document, Element: dom.window.Element, Event: dom.window.Event,
		HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement,
		IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} }, Path2D: class {},
		navigator: { maxTouchPoints: 0, userAgent: "fixture" },
		localStorage: { getItem: () => null, setItem() {} },
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			const method = init?.method ?? "GET";
			const answer = route?.(path, init);
			if (answer) return answer;
			if (method === "GET") {
				if (path === "/api/graph" || path.startsWith("/api/graph?space=")) {
					return new Promise<Response>(resolve => requests.push({ path, resolve }));
				}
				if (path === "/api/dsh-workspace") return Response.json({
					active: spaces[0]!.id, spaces, courses: {}, tasks: [], approvals: [], traces: {},
					permissions: [], defaultPermissions: [], flavor: { mode: "learn", autoNotes: false },
				});
				if (path === "/api/graph/status") return Response.json({ runs: [] });
				if (path === "/api/graph/costs") return Response.json(null);
				if (path === "/api/graph/sources") return new Response(null, { status: 503 });
				if (path === "/api/graph/render-settings") return Response.json({});
			}
			unexpected.push(method + " " + path);
			throw new Error("Unmapped fixture request");
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	// React must detect modern input events before loading the DOM client.
	Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
	Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat", configurable: true });
	const restoreDom = installModalDom(dom);
	if (route) {
		const nativeInputClick = dom.window.HTMLInputElement.prototype.click;
		t.mock.method(dom.window.HTMLInputElement.prototype, "click", function (this: HTMLInputElement) {
			if (this.type === "checkbox") this.checked = !this.checked;
			nativeInputClick.call(this);
		});
	}
	const fixtureStyle = globalThis.getComputedStyle;
	t.mock.method(globalThis, "getComputedStyle", (element: Element) => ({
		...fixtureStyle(element), fontFamily: "fixture", getPropertyValue: () => "",
	}));
	t.mock.method(globalThis, "requestAnimationFrame", () => 1);
	t.mock.method(globalThis, "cancelAnimationFrame", () => {});
	t.mock.method(Object.getPrototypeOf(dom.document.createElement("canvas")), "getContext", () => ({
		fillStyle: "#000000", setTransform() {}, fillRect() {}, getImageData: () => ({ data: [0, 0, 0, 255] }),
	}));
	for (const method of ["setData", "setSettings", "setVisible", "setRegionTuning", "setPhysicsTuning"] as const) {
		t.mock.method(GraphCanvasRenderer.prototype, method, function (this: unknown) {
			if (method === "setData" && route) callbacks = (this as { callbacks: SelectionCallbacks }).callbacks;
		});
	}
	t.mock.method(console, "error", (message: unknown, ...args: unknown[]) => {
		if (message !== "[graph] fetch failed:") process.stderr.write(String(message) + " " + args.join(" ") + "\n");
	});
	const host = dom.document.querySelector("#root")!;
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			t.mock.restoreAll();
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
		assert.deepEqual(unexpected, [], "only mapped mock GETs were used");
	});
	await act(async () => root.render(
		<InteractionLayersProvider><PathnameContext.Provider value="/chat/new"><ServerEventsProvider connect={connect}>
			<LanguageProvider initial={locale}><WorkspaceProvider><ScopeProbe /><GraphView /></WorkspaceProvider></LanguageProvider>
		</ServerEventsProvider></PathnameContext.Provider></InteractionLayersProvider>,
	));
	return {
		dom, get, host, requests,
		pick: (id: string) => act(async () => {
			assert.ok(callbacks, "Graph instantiated its renderer");
			callbacks.onSelect(id, { x: 100, y: 100 });
		}),
		click: (id: string) => act(async () => { const element = get(id); assert.ok(element, id); element.click(); }),
		status: () => get("graph-read-status"), retry: () => get<HTMLButtonElement>("graph-read-retry"),
		reply: (i: number, response: Response) => act(async () => requests[i]!.resolve(response)),
		revise: () => act(async () => { dom.window.dispatchEvent(new dom.window.Event("lh:graph-revision")); }),
	};
}


test("initial graph read rejection allows one focusable retry and recovers in place", async t => {
	const f = await mount(t, "en");
	const status = f.status();
	assert.deepEqual(f.requests.map(r => r.path), ["/api/graph"]);
	assert.ok(f.host.querySelector('[aria-busy="true"]'));
	await f.reply(0, refuse());
	const retry = f.retry();
	assert.ok(retry, "retry without navigating away or opening the file picker");
	assert.ok(status && f.status() === status && status.getAttribute("role") === "status");
	assert.equal(status.textContent, "Unable to load knowledge graph.");
	assert.equal(retry.getAttribute("aria-describedby"), status.id);
	await act(async () => { retry.focus(); retry.click(); retry.click(); });
	assert.equal(f.retry(), retry);
	assert.equal(retry.getAttribute("aria-disabled"), "true");
	assert.equal(f.dom.document.activeElement, retry);
	assert.equal(status.textContent, "Retrying…");
	await act(async () => { retry.click(); });
	assert.equal(f.requests.length, 2);
	await f.reply(1, refuse());
	assert.equal(f.retry(), retry);
	assert.equal(retry.getAttribute("aria-disabled"), null);
	assert.equal(f.dom.document.activeElement, retry);
	await act(async () => { retry.click(); });
	await f.reply(2, Response.json(empty));
	assert.equal(f.status(), status);
	assert.equal(status.textContent, "Knowledge graph loaded.");
	assert.equal(f.retry(), null);
	assert.ok(f.host.textContent?.includes("Topics you study will appear here."));
	assert.equal(f.dom.document.activeElement, f.get("graph-view"));
});

test("scoped graph keeps its previous view and search during a failed refresh, and ignores replies from an old workspace", async t => {
	const f = await mount(t, "zh");
	await act(async () => { f.get<HTMLButtonElement>("fixture/a")!.click(); });
	assert.deepEqual(f.requests.map(r => r.path), ["/api/graph", "/api/graph?space=fixture%2Fa"]);
	await f.reply(1, Response.json(populated));
	await f.reply(0, refuse());
	assert.equal(f.retry(), null, "late global error cannot replace the current view");
	const canvas = f.host.querySelector("canvas");
	assert.ok(canvas);
	const search = f.host.querySelector<HTMLInputElement>('input[placeholder="搜索知识点…"]');
	assert.ok(search);
	const nativeSet = Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype, "value")?.set;
	assert.ok(nativeSet);
	await act(async () => {
		search.setAttribute("type", "text");
		search.focus();
		nativeSet.call(search, "synthetic-token");
		search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
	});
	assert.ok(f.host.textContent?.includes("没有匹配的知识点"), "the real filter is active");
	await f.revise();
	await f.reply(2, refuse());
	const retry = f.retry();
	assert.ok(retry, "a background refresh failure is recoverable without clearing the canvas");
	assert.equal(f.status()?.textContent, "无法刷新知识图谱，当前显示上次加载的内容。");
	assert.equal(f.host.querySelector("canvas"), canvas);
	assert.equal(search.value, "synthetic-token");
	assert.equal(f.dom.document.activeElement, search, "failed background refresh does not take focus");
	await act(async () => { retry.focus(); retry.click(); });
	assert.equal(f.requests[3]?.path, "/api/graph?space=fixture%2Fa");
	assert.equal(f.host.querySelector("canvas"), canvas);
	const moveTo = f.get("fixture/a")!;
	await act(async () => { moveTo.focus(); });
	await f.reply(3, Response.json(populated));
	assert.equal(f.host.querySelector("canvas"), canvas);
	assert.equal(search.value, "synthetic-token");
	assert.equal(f.dom.document.activeElement, moveTo, "success does not steal deliberately moved focus");
	await f.revise();
	await f.reply(4, refuse());
	await act(async () => { f.retry()!.click(); });
	assert.equal(f.requests[5]?.path, "/api/graph?space=fixture%2Fa");
	await act(async () => { f.get<HTMLButtonElement>("fixture-b")!.click(); });
	assert.equal(f.requests[6]?.path, "/api/graph?space=fixture-b");
	assert.equal(f.retry(), null);
	await f.reply(5, Response.json(populated));
	assert.equal(f.host.querySelector("canvas"), null, "late workspace A success cannot show A in B");
	assert.ok(f.host.querySelector('[aria-busy="true"]'));
	await f.reply(6, refuse());
	assert.equal(f.status()?.textContent, "无法加载知识图谱。");
	assert.ok(f.retry());
});

test("shared-node provenance follows confirmed source removal without closing the surviving graph card", async t => {
	const note = "src_fixture_old";
	const stillHere = "src_fixture_kept";
	const kept = "kept_fixture_session";
	const shared = { ...node, provenance: [{ chatId: note, messageId: "" }, { chatId: stillHere, messageId: "" }, { chatId: kept, messageId: "kept-anchor" }] };
	const after = { ...node, provenance: shared.provenance.slice(1) };
	const directory = (removed: boolean) => ({
		organization: { version: 1, folders: [], placements: {} },
		sources: [...(removed ? [] : [{ id: note, label: "Synthetic manual.md", kind: "notes", createdAt: "now" }]),
			{ id: stillHere, label: "Kept notes.md", kind: "notes", createdAt: "now" },
			{ id: kept, label: "Synthetic kept session", kind: "chat", createdAt: "now" }],
	});
	const canonical = (removed: boolean) => graphSnapshot({
		graphStore: {
			readNodes: () => [removed ? after : shared],
			readChains: () => [],
			readPositions: () => ({ [node.id]: { x: 20, y: 20 } }),
			readSources: () => [...(removed ? [] : [{ id: note, filePath: "Synthetic manual.md", importedAt: "now" }]),
				{ id: stillHere, filePath: "Kept notes.md", importedAt: "now" }],
		},
		chatStore: { getChat: (id: string) => id === kept ? { title: "Synthetic kept session" } : null }
	} as unknown as Parameters<typeof graphSnapshot>[0]);
	const replacement = { ...node, id: "n_fixture_other" };
	const populatedWithAnotherNode = { ...empty, nodes: [replacement], propositions: [replacement], positions: { [replacement.id]: { x: 10, y: 20 } } };
	const older = canonical(false);
	const newer = canonical(true);
	assert.deepEqual(older.nodeSessions[node.id], [note, stillHere, kept]);
	assert.deepEqual(newer.nodeSessions[node.id], [stillHere, kept]);
	assert.ok(newer.nodes.some(n => n.id === node.id));
	assert.equal(newer.fileSources[note], undefined);
	const deletions: unknown[] = [];
	let removed = false;
	const f = await mount(t, "en", (path, init) => {
		if (path !== "/api/graph/sources") return undefined;
		if (init?.method !== "DELETE") return Response.json(directory(removed));
		deletions.push(JSON.parse(String(init.body)));
		removed = true;
		return Response.json({ ...directory(true), graphRevision: 2 });
	});
	const invalid = () => f.host.querySelector(`a[href^="/chat/${note}"]`);
	const valid = () => f.host.querySelector(`a[href^="/chat/${kept}"]`);
	const modal = () => f.get("delete-source-dialog");
	await f.reply(0, Response.json(older));
	await f.pick(node.id);
	assert.ok(f.host.textContent?.includes("Synthetic manual.md"));
	const keptLink = valid();
	assert.equal(keptLink?.getAttribute("href"), "/chat/kept_fixture_session#message-kept-anchor");
	assert.ok(f.host.textContent?.includes("Kept notes.md"));
	assert.equal(invalid(), null, "before removal the notes source is not a chat link");
	await f.revise(); // This older background refresh will outlive the real deletion event.
	assert.equal(f.requests.length, 2);
	await f.click("open-chain-table");
	await f.click("cluster-checkbox-" + note);
	await f.click("chain-delete");
	assert.ok(modal());
	await f.click("source-delete-cancel");
	assert.equal(modal(), null);
	assert.deepEqual(deletions, []);
	assert.equal(f.requests.length, 2);
	await f.click("chain-delete");
	await f.click("source-delete-confirm");
	assert.equal(modal(), null);
	assert.deepEqual(deletions, [{ sourceIds: [note], folderIds: [], deleteSessions: false }]);
	assert.equal(f.requests.length, 3);
	await f.reply(2, Response.json(newer));
	await f.click("chain-table-close");
	assert.equal(valid(), keptLink, "retained session link stays in the same selected card");
	assert.ok(f.host.textContent?.includes("Kept notes.md"), "another real file source still belongs to the selected node");
	assert.equal(f.host.textContent?.includes("Synthetic manual.md"), false);
	const afterCanonical = invalid()?.getAttribute("href") ?? null;
	await f.reply(1, Response.json(older));
	assert.equal(f.host.textContent?.includes("Synthetic manual.md"), false, "obsolete GET did not replace accepted snapshot");
	assert.ok(valid(), "old GET did not close the valid provenance");
	assert.equal(f.requests.length, 3);
	assert.equal(invalid()?.getAttribute("href") ?? null, afterCanonical, "late background read did not cause the stale-link behavior");
	assert.equal(afterCanonical, null, "canonical graph no longer identifies removed note as a source; it must not become a nonexistent session link");
	await f.revise();
	await f.reply(3, Response.json(populatedWithAnotherNode));
	assert.ok(f.host.querySelector("canvas"), "other nodes still keep the graph mounted");
	assert.equal(valid(), null, "the card closes when its node no longer exists");
});
