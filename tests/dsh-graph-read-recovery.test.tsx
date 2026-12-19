import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { GraphNode, GraphSnapshot } from "../src/core/index.ts";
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

async function mount(t: TestContext, locale: "en" | "zh") {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const requests: Array<{ path: string; resolve(response: Response): void }> = [];
	const unexpected: string[] = [];
	const get = <E extends HTMLElement = HTMLElement>(id: string) =>
		dom.document.querySelector<E>('[data-testid="' + id + '"]');
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, Event: dom.window.Event,
		HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement,
		IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} }, Path2D: class {},
		navigator: { maxTouchPoints: 0, userAgent: "fixture" },
		localStorage: { getItem: () => null, setItem() {} },
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			const method = init?.method ?? "GET";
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
		t.mock.method(GraphCanvasRenderer.prototype, method, () => {});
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
		dom, get, host, requests, status: () => get("graph-read-status"), retry: () => get<HTMLButtonElement>("graph-read-retry"),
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
