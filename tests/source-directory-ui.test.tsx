import React, { act, useLayoutEffect } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { useSourceDirectory } from "../components/source-directory.ts";
import type { SourceDirectory } from "../src/core/index.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((yes) => { resolve = yes; });
	return { promise, resolve };
}

test("a late POST acknowledgement never overwrites a more recent event-driven hierarchy", async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const initial = { organization: { version: 1, folders: [], placements: {} }, sources: [] } satisfies SourceDirectory;
	const snapshot = (name: string): SourceDirectory => ({ ...initial, organization: { ...initial.organization,
		folders: [{ id: "folder", name, parentId: null, createdAt: "now" }],
	} });
	const acknowledge = deferred<Response>();
	const reconcile = deferred<Response>();
	let reconciliationReads = 0;
	let latest = snapshot("Initial");
	let holdRead = false;
	const values = { React, window: dom.window, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (_url: unknown, init?: RequestInit) => {
			if (init?.method === "POST") return acknowledge.promise;
			if (holdRead) { reconciliationReads++; return reconcile.promise; }
			return Response.json(latest);
		},
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(dom.document.querySelector("#root")!);
	const callbacks = new Map<string, (data: string) => void>();
	const connect = (): NotifySource => ({ onOpen: () => {}, close: () => {}, onEvent: (name, cb) => { callbacks.set(name, cb); } });
	let change!: ReturnType<typeof useSourceDirectory>["change"];
	const seen: (string | undefined)[] = [];
	function Probe() {
		const state = useSourceDirectory(true);
		change = state.change;
		useLayoutEffect(() => { seen.push(state.directory?.organization.folders[0]?.name); }, [state.directory]);
		return null;
	}
	try {
		await act(async () => { root.render(<ServerEventsProvider connect={connect}><Probe /></ServerEventsProvider>); });
		assert.equal(seen.at(-1), "Initial");
		const write = change({ action: "rename-folder", id: "folder", name: "Sidebar write" });
		await act(async () => {
			latest = snapshot("Later window write");
			callbacks.get("sources-changed")!("{}");
		});
		assert.equal(seen.at(-1), "Later window write");
		holdRead = true;
		await act(async () => {
			acknowledge.resolve(Response.json(snapshot("Sidebar write")));
			// Bounded microtask flush: the response has a JSON body, no real network.
			await acknowledge.promise;
			await new Promise(resolve => setImmediate(resolve));
		});
		assert.equal(seen.at(-1), "Later window write", "do not regress while the reconciliation GET is pending");
		await act(async () => {
			reconcile.resolve(Response.json(snapshot("Newest directory")));
			await write;
		});
		assert.equal(reconciliationReads, 1);
		assert.equal(seen.at(-1), "Newest directory");
		assert.ok(!seen.includes("Sidebar write"));
	} finally {
		await act(async () => { root.unmount(); });
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("a committed folder keeps its receipt and warns only until the latest canonical read succeeds", async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const folder = (id: string): SourceDirectory => ({ organization: { version: 1,
		folders: id ? [{ id, name: id, parentId: null, createdAt: "now" }] : [], placements: {} }, sources: [] });
	const unavailable = () => Response.json({}, { status: 503 });
	const stale = deferred<Response>();
	const reads = [Promise.resolve(Response.json(folder("before"))), Promise.resolve(unavailable()),
		stale.promise, Promise.resolve(unavailable()),
		Promise.resolve(Response.json(folder("second"))), Promise.resolve(unavailable())];
	const requests: unknown[] = [];
	let readCount = 0;
	let open = () => {};
	const callbacks = new Map<string, (data: string) => void>();
	const connect = (): NotifySource => ({
		onOpen: cb => { open = cb; }, close: () => {}, onEvent: (name, cb) => callbacks.set(name, cb),
	});
	const values = { React, window: dom.window, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: unknown, init?: RequestInit) => {
			assert.equal(url, "/api/graph/sources");
			if (init?.method === "POST") {
				const action = JSON.parse(String(init.body));
				requests.push(action);
				return Response.json({ ...folder(action.name),
					...(action.action === "create-folder" ? { createdFolderId: action.name } : {}) });
			}
			const next = reads[readCount++];
			assert.ok(next, "no implicit refresh retry");
			return next;
		},
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(dom.document.querySelector("#root")!);
	let current!: ReturnType<typeof useSourceDirectory>;
	function Probe() { current = useSourceDirectory(true); return null; }
	const listed = () => current.directory?.organization.folders[0]?.id;
	const create = (name: string) => current.change({ action: "create-folder", name, parentId: null });
	const message = "Folder created, but the folder list couldn't refresh.";
	try {
		await act(async () => root.render(<ServerEventsProvider connect={connect}><Probe /></ServerEventsProvider>));
		await act(async () => { assert.equal(await create("first"), "first"); });
		assert.equal(listed(), "before", "keep the last canonical list, not the commit snapshot");
		assert.equal(current.failure, message);
		assert.equal(readCount, 2);
		assert.equal(requests.length, 1);
		let pending!: Promise<string | undefined>;
		await act(async () => { pending = create("second"); });
		assert.equal(readCount, 3);
		assert.equal(current.failure, message, "the first warning is still visible while the second refresh is pending");
		await act(async () => current.clearFailure());
		assert.equal(current.failure, "", "dismiss the first warning");
		await act(async () => callbacks.get("sources-changed")!("{}"));
		assert.equal(readCount, 4);
		assert.equal(current.failure, message, "dismissing the first warning cannot silence a failed refresh for the second create");
		await act(async () => { stale.resolve(Response.json(folder("stale"))); assert.equal(await pending, "second"); });
		assert.equal(listed(), "before", "a superseded successful response cannot replace last good data");
		assert.equal(current.failure, message, "the superseded response cannot clear the warning");
		await act(async () => open());
		assert.equal(listed(), "second");
		assert.equal(current.failure, "");
		assert.equal(readCount, 5);
		await act(async () => { await current.change({ action: "rename-folder", id: "second", name: "renamed" }); });
		assert.equal(readCount, 6);
		assert.equal(listed(), "second");
		assert.equal(current.failure, "", "a failed rename refresh does not claim a folder was created");
		assert.deepEqual(requests, [
			{ action: "create-folder", name: "first", parentId: null },
			{ action: "create-folder", name: "second", parentId: null },
			{ action: "rename-folder", id: "second", name: "renamed" },
		]);
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});
