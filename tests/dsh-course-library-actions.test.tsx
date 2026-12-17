import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

const previousPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { CourseLibrary, WorkspaceNav } = await import("../components/dsh/navigator.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

const lesson = { key: "old-fixture", title: "Legacy fixture", source: "archive fixture", updated: "2026-01-01" };
const target = { id: "target-fixture", root: "Workspace fixture", name: "Workspace fixture" };
const dialog = '[data-testid="dsh-library-dialog"]';
const statusSelector = dialog + ' footer [role="status"]';

function deferredResponse() {
	let resolve!: (response: Response) => void;
	const promise = new Promise<Response>(done => { resolve = done; });
	return { promise, resolve };
}

function PresetOpener() {
	const w = useWorkspace();
	return <button data-testid="fixture-opener" onClick={() => w?.manage(lesson.key)}>Choose fixture</button>;
}

async function mount(t: TestContext, language: "en" | "zh", selected: boolean, post: (payload: { action: string }) => Promise<Response>) {
	const dom = parseHTML('<html><head></head><body><main id="root"></main></body></html>');
	const globals = {
		React, window: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/chats") return Response.json({ chats: [] });
			assert.equal(url, "/api/dsh-workspace", "all workspace requests use synthetic replies");
			if (init?.method !== "POST") return Response.json({ active: target.id, spaces: [target], approvals: [], tasks: [], courses: {} });
			const payload = JSON.parse(String(init.body)) as { action: string };
			if (payload.action === "legacy") return Response.json([lesson]);
			return post(payload);
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
		} finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const router = { bfcacheId: "course-actions", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/new"><ServerEventsProvider connect={connect}><LanguageProvider initial={language}>
				<WorkspaceProvider><WorkspaceNav /><PresetOpener /><CourseLibrary /></WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	const get = <E extends HTMLElement = HTMLElement>(selector: string) => dom.document.querySelector<E>(selector);
	await act(async () => {
		const open = get(selected ? '[data-testid="fixture-opener"]' : '[data-testid="dsh-library"]');
		assert.ok(open);
		open.click();
	});
	return { get, focused: () => dom.document.activeElement, count: (selector: string) => dom.document.querySelectorAll(selector).length };
}

test("legacy preview failure is announced in the existing footer while focus stays on Open", async t => {
	const refused = deferredResponse();
	let reads = 0;
	const { get, focused, count } = await mount(t, "zh", false, async payload => {
		assert.deepEqual(payload, { action: "legacy-view", key: lesson.key });
		if (++reads === 1) return refused.promise;
		return Response.json({ ...lesson, excerpt: "Synthetic preview" });
	});
	const open = get<HTMLButtonElement>(dialog + ' .ds-course button.ds-icon');
	assert.ok(open);
	const status = get(statusSelector);
	assert.ok(status, "mount the action status before a request can start");
	assert.equal(status.textContent, "");
	assert.equal(status.getAttribute("aria-atomic"), "true");
	await act(async () => { open.focus(); open.click(); });
	await act(async () => { refused.resolve(Response.json({ error: "Fixture preview unavailable" }, { status: 503 })); });
	assert.equal(get(statusSelector) === status, true);
	assert.equal(count(statusSelector), 1);
	assert.equal(status.textContent, "无法预览这节旧课，请重试。 Fixture preview unavailable");
	assert.equal(focused() === open, true);
	assert.equal(get(dialog + " h2")?.textContent, "全局课程");
	await act(async () => { open.click(); });
	assert.equal(reads, 2);
	assert.equal(get(dialog + " pre")?.textContent, "Synthetic preview");
});

test("pending and failed assignment preserve the focused control and permit one explicit retry", async t => {
	const refused = deferredResponse(), succeeded = deferredResponse();
	const requests: unknown[] = [];
	const { get, focused, count } = await mount(t, "en", true, async payload => {
		assert.equal(payload.action, "import");
		requests.push(payload);
		return (requests.length === 1 ? refused : succeeded).promise;
	});
	const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
	assert.ok(assign);
	const status = get(statusSelector);
	const payload = { action: "import", keys: [lesson.key], space: target.id };
	assert.equal(assign.textContent, "Assign selected lessons (1)");
	await act(async () => {
		assign.focus();
		assign.click();
		assign.click(); // Even two activations before React commits may issue only one request.
	});
	assert.deepEqual(requests, [payload]);
	assert.equal(assign.hasAttribute("disabled"), false, "native disabled would drop keyboard focus");
	assert.equal(assign.getAttribute("aria-disabled"), "true");
	assert.equal(focused() === assign, true);
	assert.ok(status, "retain a mounted status for asynchronous updates");
	assert.equal(get(statusSelector) === status, true);
	assert.equal(count(statusSelector), 1);
	assert.equal(status.textContent, "Assigning selected lessons…");
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [payload]);
	await act(async () => { refused.resolve(Response.json({ error: "Fixture assignment unavailable" }, { status: 503 })); });
	assert.equal(assign.getAttribute("aria-disabled"), null);
	assert.equal(focused() === assign, true);
	assert.equal(assign.textContent, "Assign selected lessons (1)");
	assert.equal(get<HTMLInputElement>(dialog + ' input[type="checkbox"]')?.checked, true);
	assert.equal(status.textContent, "Could not finish assigning the selected lessons. Try again. Fixture assignment unavailable");
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [payload, payload]);
	assert.equal(status.textContent, "Assigning selected lessons…");
	await act(async () => { succeeded.resolve(Response.json({})); });
	assert.equal(get(dialog), null);
});

for (const late of ["success", "failure"] as const) {
	test(`an earlier preview ${late} cannot displace the assignment error or its retry button`, async t => {
		const preview = deferredResponse();
		let attempts = 0;
		const { get, focused } = await mount(t, "en", true, async payload => {
			if (payload.action === "legacy-view") return preview.promise;
			assert.deepEqual(payload, { action: "import", keys: [lesson.key], space: target.id });
			return ++attempts === 1 ? Response.json({ error: "Assignment unavailable" }, { status: 503 }) : Response.json({});
		});
		const open = get<HTMLButtonElement>(dialog + ' .ds-course button.ds-icon');
		const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
		assert.ok(open && assign);
		await act(async () => { open.click(); });
		await act(async () => { assign.focus(); assign.click(); });
		const message = "Could not finish assigning the selected lessons. Try again. Assignment unavailable";
		assert.equal(get(statusSelector)?.textContent, message);
		await act(async () => { preview.resolve(late === "success"
			? Response.json({ ...lesson, excerpt: "Earlier preview" })
			: Response.json({ error: "Earlier preview unavailable" }, { status: 503 })); });
		assert.equal(get(statusSelector)?.textContent, message);
		assert.equal(focused() === assign, true);
		await act(async () => { assign.click(); });
		assert.equal(attempts, 2);
		assert.equal(get(dialog), null);
	});
}
