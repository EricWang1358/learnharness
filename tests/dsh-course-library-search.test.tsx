import React, { act } from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import type { NotifySource } from "../components/server-events.tsx";
import { installModalDom } from "./modal-dom.ts";

test("Global Courses searches canonical Unicode spellings without losing accents or filters", async t => {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const updatedAt = "2026-12-17T12:00:00Z";
	const chats = [
		{ id: "nfc", title: "Café lessons", updatedAt },
		{ id: "nfd", title: "Cafe\u0301 notes", updatedAt },
		{ id: "plain", title: "Cafe plain", updatedAt },
		{ id: "kana", title: "Workspace path match", updatedAt },
		{ id: "width", title: "Ｆｕｌｌ", updatedAt },
		{ id: "case", title: "ǰournal", updatedAt },
	];
	const archive = [{ key: "fixture-legacy", title: "Legacy source match", source: "한글 archive", updated: updatedAt }];
	const space = { id: "fixture-space", name: "Fixture space", root: "C:/カ\u3099イト\u3099" };
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/chats") return Response.json({ chats });
			assert.equal(String(input), "/api/dsh-workspace");
			if (init?.method === "POST") {
				assert.deepEqual(JSON.parse(String(init.body)), { action: "legacy" }, "search never writes workspace state");
				return Response.json(archive);
			}
			return Response.json({ active: null, spaces: [space], courses: { kana: { spaceId: space.id } }, approvals: [], tasks: [] });
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	// React detects modern input events on import. Install the DOM first.
	Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
	Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat", configurable: true });
	const restoreDom = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
	const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
	const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
	const { ServerEventsProvider } = await import("../components/server-events.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const previousPrefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
	const { CourseLibrary, WorkspaceNav } = await import("../components/dsh/navigator.tsx");
	if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = previousPrefix;
	const app = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => app.unmount());
			await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
		} finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const router = {
		bfcacheId: "nfc-course-search", back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {},
		push() { assert.fail("search doesn't navigate"); },
	};
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => app.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/new"><ServerEventsProvider connect={connect}><LanguageProvider initial="en">
				<WorkspaceProvider><WorkspaceNav /><CourseLibrary /></WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	async function click(selector: string) {
		const node = dom.document.querySelector<HTMLButtonElement>(selector);
		assert.ok(node, selector);
		await act(async () => { node.click(); });
	}
	await click('[data-testid="dsh-library"]');
	const input = dom.document.querySelector<HTMLInputElement>('input[aria-label="Search all lessons"]');
	assert.ok(input);
	const nativeSetValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
	assert.ok(nativeSetValue);
	const search = async (text: string) => {
		await act(async () => {
			// LinkeDOM needs an explicit type for each edit; React can
			// remove it on render, while browsers default back to text.
			if (!input.hasAttribute("type")) input.setAttribute("type", "text");
			if (dom.document.activeElement !== input) input.focus();
			nativeSetValue.call(input, text);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		assert.ok(dom.document.activeElement === input, "filtering keeps search focused");
		return [...dom.document.querySelectorAll(".ds-course strong")].map(node => node.textContent);
	};
	const accented = ["Café lessons", "Cafe\u0301 notes"];
	const cases = [
		["  CAFE\u0301  ", accented],
		["Café", accented],
		["Cafe", ["Cafe plain"]],
		["ガイド", ["Workspace path match"]],
		["カイト", []],
		["한글", ["Legacy source match"]],
		["J\u030C", ["ǰournal"]],
		["Full", []],
		["ｆｕｌｌ", ["Ｆｕｌｌ"]],
	] as const;
	const results = [];
	for (const [query] of cases) results.push(await search(query));
	assert.deepEqual(results, cases.map(([, matches]) => matches));
	await click('button[aria-label^="Filter lessons"]');
	await click('button[role="menuitemradio"][value="fixture-space"]');
	assert.deepEqual(await search("Café"), [], "workspace selection still limits the search");
	assert.deepEqual(await search("ガイド"), ["Workspace path match"]);
	assert.deepEqual(await search("  "), ["Workspace path match"], "empty query keeps the workspace filter");
});
