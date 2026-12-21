import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import type { ImageSnapshot } from "../src/core/index.ts";

const id = { a: "a".repeat(64), b: "b".repeat(64) } as const;
const snapshot: ImageSnapshot = {
	mimeType: "image/png", width: 1, height: 1,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lYsAAAAASUVORK5CYII=",
};
const endpoint = (choice: keyof typeof id) => "/api/chats/fixture-reader/images/" + id[choice];

async function mount(t: TestContext) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="host"></main></body></html>');
	const requests: Array<{ url: string; signal: AbortSignal; settle: (result: Response) => void }> = [];
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.ok(String(url) === endpoint("a") || String(url) === endpoint("b"));
			assert.equal(init?.method ?? "GET", "GET");
			assert.ok(init?.signal);
			const signal = init.signal!;
			return new Promise<Response>(settle => requests.push({ url: String(url), signal, settle }));
		},
	};
	const originals = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restore = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const { ChatActionsContext } = await import("../components/chat.tsx");
	const { ImageCard } = await import("../components/artifacts/image-card.tsx");
	const { useImageSnapshot } = await import("../components/artifacts/use-image-snapshot.ts");
	function PassiveSnapshot({ id }: { id: string }) {
		const state = useImageSnapshot(id);
		return <div data-testid="passive-snapshot" role="status">{state.image ? "Available" : state.failed ? "Failed" : "Loading"}</div>;
	}
	const root = createRoot(dom.document.getElementById("host")!);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			restore();
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const render = (choice: keyof typeof id | null, parentMarker = 0, context = true, passive = false) => act(async () => root.render(
		<ChatActionsContext.Provider value={context ? { chatId: "fixture-reader",
			syncFromServer: async () => assert.fail("no unrelated sync"), sendText: () => assert.fail("must not submit"),
			openSetup: () => assert.fail("must not open setup") } : null}>
			{choice && (passive ? <PassiveSnapshot id={id[choice]} /> :
				<ImageCard part={{ type: "tool-show_image", state: "output-available", toolCallId: "existing-card",
					output: { snapshotId: id[choice], path: "/fictional/source.png", caption: "Synthetic image " + choice,
						mimeType: "image/png", width: 1, height: 1 } }} />)}
			<input aria-label="Other visible field" defaultValue={String(parentMarker)} />
		</ChatActionsContext.Provider>));
	const respond = (i: number, response: Response) => act(async () => { requests[i]!.settle(response); });
	const card = () => dom.document.querySelector('[data-testid="image-card"]');
	return { render, requests, respond, card,
		status: () => dom.document.querySelector('[role="status"]'),
		other: () => dom.document.querySelector<HTMLInputElement>('input[aria-label="Other visible field"]')!,
		focus: () => dom.document.activeElement,
		image: () => card()?.querySelector("img"),
		retry: () => [...dom.document.querySelectorAll<HTMLButtonElement>("button")].find(button =>
			/retry/i.test(button.textContent ?? "") || /retry/i.test(button.getAttribute("aria-label") ?? "")),
	};
}

test("a saved image loads once and remains available through an unrelated read-only view rerender", async t => {
	const f = await mount(t);
	await f.render("a");
	assert.equal(f.status()?.textContent, "Loading image…");
	await f.respond(0, Response.json(snapshot));
	assert.equal(f.image()?.getAttribute("alt"), "Synthetic image a");
	assert.equal(f.image()?.getAttribute("src"), "data:image/png;base64," + snapshot.data);
	const card = f.card();
	await f.render("a", 1);
	assert.equal(f.card() === card, true);
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a")]);
});


test("an in-place retry reuses the same reader and fetches the same snapshot exactly once", async t => {
	const f = await mount(t);
	await f.render("a");
	const status = f.status();
	await f.respond(0, Response.json({ error: "Mock transient reader outage" }, { status: 503 }));
	assert.match(f.status()?.textContent ?? "", /Image snapshot could not be loaded/);
	await f.render("a", 1);
	assert.equal(f.image(), undefined);
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a")], "unrelated rerender is not a retry");
	const retry = f.retry();
	assert.ok(retry, "ordinary transient failure must offer explicit recovery");
	await act(async () => {
		retry.focus();
		retry.click();
		retry.click();
	});
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a"), endpoint("a")]);
	assert.equal(f.status() === status, true, "loading and error share the same live status");
	assert.equal(f.status()?.textContent, "Loading image…");
	assert.equal(f.retry() === retry, true, "pending preserves the user's retry control");
	assert.equal(retry.getAttribute("aria-disabled"), "true");
	assert.equal(f.focus() === retry, true);
	await act(async () => { retry.click(); f.other().focus(); });
	assert.equal(f.requests.length, 2);
	await f.respond(1, Response.json(snapshot));
	assert.equal(f.image()?.getAttribute("alt"), "Synthetic image a");
	assert.equal(f.focus() === f.other(), true, "a late completion leaves focus elsewhere alone");
	assert.equal(f.retry(), undefined);
});

test("switching snapshots while retrying aborts the old read and isolates feedback", async t => {
	const f = await mount(t);
	await f.render("a");
	await f.respond(0, Response.json({ error: "Mock current refusal" }, { status: 503 }));
	const retry = f.retry();
	assert.ok(retry);
	await act(async () => { retry.click(); });
	assert.equal(f.requests[1]!.signal.aborted, false);
	await f.render("b");
	assert.equal(f.requests[1]!.signal.aborted, true);
	assert.equal(f.retry(), undefined, "a fresh snapshot is not a retry of the old visit");
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a"), endpoint("a"), endpoint("b")]);
	await f.respond(2, Response.json(snapshot));
	const image = f.image();
	assert.equal(image?.getAttribute("alt"), "Synthetic image b");
	await f.respond(1, Response.json({ error: "Old mock transient reader outage" }, { status: 503 }));
	assert.equal(f.image() === image, true);
	assert.equal(f.status(), null);
	await f.render("a");
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a"), endpoint("a"), endpoint("b"), endpoint("a")]);
	assert.equal(f.retry(), undefined, "revisiting A gets its ordinary initial load");
	assert.equal(f.status()?.textContent, "Loading image…");
	await f.respond(3, Response.json(snapshot));
	assert.equal(f.image()?.getAttribute("alt"), "Synthetic image a");
});

test("a retired initial read's late refusal cannot replace a newer snapshot", async t => {
	const f = await mount(t);
	await f.render("a");
	await f.render("b");
	assert.equal(f.requests[0]!.signal.aborted, true);
	await f.respond(1, Response.json(snapshot));
	await f.respond(0, Response.json({ error: "Old mock refusal" }, { status: 503 }));
	assert.equal(f.image()?.getAttribute("alt"), "Synthetic image b");
	assert.equal(f.status(), null);
	assert.equal(f.requests.length, 2);
});

test("no session identity and the passive snapshot consumer do not gain retries", async t => {
	const f = await mount(t);
	await f.render("a", 0, false);
	assert.match(f.status()?.textContent ?? "", /Image snapshot could not be loaded/);
	assert.equal(f.retry(), undefined);
	assert.equal(f.requests.length, 0);
	await f.render("a", 0, true, true);
	await f.respond(0, Response.json({ error: "Mock passive reader refusal" }, { status: 503 }));
	assert.equal(f.status()?.textContent, "Failed");
	await f.render("a", 1, true, true);
	assert.equal(f.status()?.textContent, "Failed");
	assert.equal(f.retry(), undefined);
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a")]);
});

test("a quick return to a failed image reports only its newly pending read", async t => {
	const f = await mount(t);
	await f.render("a");
	await f.respond(0, Response.json({ error: "Mock first visit failure" }, { status: 503 }));
	assert.match(f.status()?.textContent ?? "", /Image snapshot could not be loaded/);
	await f.render("b");
	await f.render("a");
	assert.equal(f.requests[1]!.signal.aborted, true);
	assert.deepEqual(f.requests.map(r => r.url), [endpoint("a"), endpoint("b"), endpoint("a")]);
	assert.equal(f.status()?.textContent, "Loading image…");
	assert.equal(f.retry(), undefined, "the retired A error cannot offer a retry while new A is loading");
	await f.respond(1, Response.json({ error: "Mock retired reader failure" }, { status: 503 }));
	assert.equal(f.status()?.textContent, "Loading image…");
	await f.respond(2, Response.json(snapshot));
	assert.equal(f.image()?.getAttribute("alt"), "Synthetic image a");
	assert.equal(f.requests.length, 3);
});
