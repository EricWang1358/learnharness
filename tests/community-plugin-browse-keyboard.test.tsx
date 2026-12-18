import React, { act, useState } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { CommunityPluginBrowser } from "../components/settings/community-plugin-browser.tsx";
import type { CommunityOffer } from "../src/core/community-catalog.ts";
import { installModalDom } from "./modal-dom.ts";

const results = ["Alpha", "Beta", "Gamma"];
const release = {
	version: "1.0.0", apiVersion: 1, minAppVersion: "1.0.0", publishedAt: "2026-01-01T00:00:00Z",
	tag: "v1.0.0", asset: "fixture.zip", sha256: "a".repeat(64),
};
const offers: CommunityOffer[] = results.map((name, i) => ({
	listing: { id: name.toLowerCase(), name, author: "Fixture author", description: "Fixture", repository: "fixtures/" + name, downloadCount: 30 - i, releases: i === 1 ? [release] : [] },
	release: i === 1 ? release : null, action: i === 1 ? "Install" : null, uninstallable: false,
}));
const betaReadme = "/api/plugin-catalog/beta?sha256=" + release.sha256;

async function mount(t: TestContext) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const requests: string[] = [];
	const operations: string[] = [];
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if ((init?.method ?? "GET") === "GET" && path === "/api/plugin-catalog") {
				requests.push(path);
				return Response.json({ offers });
			}
			if ((init?.method ?? "GET") === "GET" && path === betaReadme) {
				requests.push(path);
				return Response.json({ repository: "fixtures/Beta", commit: "b".repeat(40), path: null, markdown: null });
			}
			operations.push((init?.method ?? "GET") + " " + path);
			throw new Error("No other fixture operation is allowed");
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
	Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat", configurable: true });
	const restoreDom = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(dom.document.getElementById("root")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
		}
		finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
		assert.deepEqual(operations, []);
	});
	const router = { bfcacheId: "browse-keyboard-fixture", back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {}, push() { operations.push("navigation"); } };
	function Harness() {
		const [open, setOpen] = useState(false);
		return <InteractionLayersProvider><AppRouterContext.Provider value={router}><KeyboardShortcuts />
			<button type="button" id="browse-fixture-opener" onClick={() => setOpen(true)}>Open Browse</button>
			{open && <CommunityPluginBrowser onClose={() => setOpen(false)} onInstall={() => operations.push("install")}
				onUninstall={() => operations.push("uninstall")} onOpenSettings={() => operations.push("settings")} />}
		</AppRouterContext.Provider></InteractionLayersProvider>;
	}
	await act(async () => root.render(<Harness />));
	const find = <E extends HTMLElement = HTMLElement>(selector: string) => dom.document.querySelector<E>(selector);
	const opener = find<HTMLButtonElement>("#browse-fixture-opener")!;
	const search = () => find<HTMLInputElement>('input[aria-label="Search plugins"]')!;
	const item = (name: string) => find<HTMLButtonElement>('button[aria-label="Open ' + name + '"]')!;
	const heading = () => find('[data-testid="community-plugin-details"] h3');
	const active = () => dom.document.activeElement;
	const press = async (key: string, mods: { shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {}) => {
		const focused = active();
		assert.ok(focused);
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(event, { key, ...mods });
		await act(async () => {
			focused.dispatchEvent(event);
			// LinkeDOM has no native activation for Enter on a button.
			if (key === "Enter" && !event.defaultPrevented && focused.tagName === "BUTTON") {
				const click = new dom.window.Event("click", { bubbles: true, cancelable: true });
				Object.assign(click, { detail: 0 });
				focused.dispatchEvent(click);
			}
		});
		return event.defaultPrevented;
	};
	const filter = (value: string) => act(async () => {
		const input = search();
		input.focus();
		Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
	const pointer = (button: HTMLButtonElement) => act(async () => {
		button.focus();
		const event = new dom.window.Event("click", { bubbles: true, cancelable: true });
		Object.assign(event, { detail: 1 });
		button.dispatchEvent(event);
	});
	await act(async () => { opener.focus(); opener.click(); });
	assert.ok(active() === search(), "Browse initially focuses Search");
	return { requests, find, opener, search, item, heading, active, press, filter, pointer };
}

test("Browse keys reach and open results and let the reader return without an extra request or operation", async t => {
	const f = await mount(t);
	assert.equal(await f.press("Tab"), true, "keep the application's existing Tab rule");
	assert.ok(f.active() === f.search(), "Tab leaves Search focused");
	await f.press("ArrowDown", { isComposing: true });
	await f.press("ArrowDown", { keyCode: 229 });
	assert.ok(f.active() === f.search(), "an IME candidate list owns its arrows");
	await f.press("ArrowDown");
	assert.ok(f.active() === f.item("Alpha"), "Down from Search focuses the first result");
	await f.press("End");
	assert.ok(f.active() === f.item("Gamma"), "End focuses the last result");
	await f.press("ArrowUp");
	assert.ok(f.active() === f.item("Beta"), "Beta is the focused result");
	assert.ok(!f.heading(), "moving over a result never opens it");
	assert.deepEqual(f.requests, ["/api/plugin-catalog"]);
	await f.press("Enter");
	assert.ok(f.active() === f.heading(), "explicit keyboard activation leads into the opened details");
	assert.equal(f.heading()?.textContent, "Beta");
	assert.deepEqual(f.requests, ["/api/plugin-catalog", betaReadme]);
	await f.press("ArrowDown");
	assert.equal(f.active()?.getAttribute("aria-label"), "Close Browse");
	await f.press("ArrowDown");
	assert.equal(f.active()?.getAttribute("aria-label"), "Install Beta", "inspect an existing action without invoking it");
	await f.press("ArrowLeft");
	assert.ok(!f.heading());
	assert.ok(f.active() === f.item("Beta"), "Beta is the focused result");
	assert.deepEqual(f.requests, ["/api/plugin-catalog", betaReadme]);
});

test("Browse respects filtered results, a missing opener, pointer focus, and the existing Escape close", async t => {
	const f = await mount(t);
	await f.filter("Gamma");
	assert.ok(!f.item("Beta"));
	await f.press("ArrowUp");
	assert.ok(f.active() === f.item("Gamma"), "only currently filtered result is considered");
	await f.press("Enter");
	assert.equal(f.heading()?.textContent, "Gamma");
	await f.filter("no-match-fixture");
	await f.press("ArrowDown");
	assert.ok(f.active() === f.search(), "no result keeps focus in Search");
	await act(async () => f.heading()!.focus());
	await f.press("ArrowLeft");
	assert.ok(f.active() === f.search(), "Back falls back to Search when the opener no longer matches");
	assert.ok(!f.heading());
	await f.filter("Alpha");
	await f.pointer(f.item("Alpha"));
	assert.ok(f.active() === f.item("Alpha"), "pointer selection keeps its existing card focus");
	assert.equal(f.heading()?.textContent, "Alpha");
	await f.press("Escape");
	await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
	assert.ok(!f.find('[data-testid="community-plugin-browser"]'));
	assert.ok(f.active() === f.opener, "Escape restores the original Browse opener");
	assert.deepEqual(f.requests, ["/api/plugin-catalog"]);
});
