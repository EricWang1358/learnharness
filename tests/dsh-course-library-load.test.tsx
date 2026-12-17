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
const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
const { CourseLibrary, WorkspaceNav } = await import("../components/dsh/navigator.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

async function mount(t: TestContext, language: "zh" | "en", replies: (url: string) => Promise<Response>) {
	const dom = parseHTML('<html><head></head><body><main id="root"></main></body></html>');
	const globals = {
		React, window: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/chats") return replies("chats");
			assert.equal(url, "/api/dsh-workspace", "no real or unrelated endpoints");
			if (init?.method === "POST") {
				assert.deepEqual(JSON.parse(String(init.body)), { action: "legacy" });
				return replies("legacy");
			}
			return Response.json({ spaces: [], approvals: [], tasks: [], courses: {} });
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
	const router = { bfcacheId: "course-library", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/new"><ServerEventsProvider connect={connect}><LanguageProvider initial={language}>
				<WorkspaceProvider><WorkspaceNav /><CourseLibrary /></WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	const get = (selector: string) => dom.document.querySelector<HTMLElement>(selector);
	const click = async (selector: string) => act(async () => {
		const node = get(selector);
		assert.ok(node, selector);
		node.click();
	});
	await click('[data-testid="dsh-library"]');
	return { get, click, focused: () => dom.document.activeElement };
}

const cases = [
	{ label: "HTTP error in current lessons", key: "chats", response: () => Response.json({ chats: [] }, { status: 503 }), language: "en" },
	{ label: "unexpected course payload", key: "chats", response: () => Response.json({}), language: "zh" },
	{ label: "invalid current lesson row", key: "chats", response: () => Response.json({ chats: [null] }), language: "en" },
	{ label: "invalid legacy lesson row", key: "legacy", response: () => Response.json([{}]), language: "zh" },
	{ label: "HTTP error in legacy lessons", key: "legacy", response: () => Response.json({ error: "internal fixture detail" }, { status: 503 }), language: "en" },
] as const;

for (const scenario of cases) {
	test(`course library recovers from ${scenario.label} without pretending the list is empty`, async t => {
		const attempted = deferred<Response>(), retried = deferred<Response>();
		let requests = 0;
		const { get, click, focused } = await mount(t, scenario.language, async kind => {
			if (kind === scenario.key) return (++requests === 1 ? attempted : retried).promise;
			return Response.json(kind === "chats" ? { chats: [] } : []);
		});
		const copy = scenario.language === "zh" ? {
			loading: "正在读取课程…", error: "无法读取课程。", retry: "重试", empty: "没有匹配的课程",
		} : { loading: "Loading lessons…", error: "Could not load lessons.", retry: "Retry", empty: "No matching lessons" };
		const box = '[data-testid="dsh-library-dialog"] .ds-scroll';
		const status = get(box + ' [role="status"]');
		assert.equal(status?.textContent, copy.loading);
		await act(async () => { attempted.resolve(scenario.response()); });
		assert.equal(get(box + ' [role="alert"]')?.textContent, copy.error);
		assert.equal(status?.textContent, "");
		const retry = get(box + " button");
		assert.equal(retry?.textContent, copy.retry);
		retry?.focus();
		assert.ok(!get(box)?.textContent?.includes("internal fixture detail"));

		await click(box + " button");
		assert.equal(focused(), get('[data-testid="dsh-library-dialog"] input[type="text"], [data-testid="dsh-library-dialog"] .ds-search input'));
		assert.equal(status?.textContent, copy.loading);
		await act(async () => { retried.resolve(Response.json(scenario.key === "chats" ? { chats: [] } : [])); });
		assert.equal(get(box + ' [role="status"]'), status);
		assert.equal(status?.textContent, copy.empty);
		assert.equal(get(box + ' [role="alert"]'), null);
		assert.equal(requests, 2);
	});
}
