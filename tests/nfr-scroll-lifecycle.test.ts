import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import React, { act, createElement, StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useAnchoredPlacement } from "../components/anchored-popup-placement.ts";
import { SessionKindFilterGroup } from "../components/sidebar.tsx";

test("tracked popup rests between invalidations, bounds motion and releases listeners", async () => {
	const { window, document } = parseHTML(`<html><body><aside></aside><div data-page-frame><header data-top-bar-flow><button></button></header></div><div id="popup"></div><div id="root"></div></body></html>`);
	const anchorRef = { current: document.querySelector("button")! };
	const root = { current: document.querySelector<HTMLDivElement>("#popup")! };
	const frames = new Map<number, FrameRequestCallback>();
	const observed = new Set<Element>();
	let serial = 0, reads = 0, x = 10;
	let resize = () => {};
	const values = {
		React, window, document, Element: window.Element, MutationObserver: window.MutationObserver,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++serial, callback); return serial; },
		cancelAnimationFrame(id: number) { frames.delete(id); },
		ResizeObserver: class {
			constructor(callback: () => void) { resize = callback; }
			observe(element: Element) { observed.add(element); }
			disconnect() { observed.clear(); }
		},
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	const step = async (now = performance.now()) => {
		assert.equal(frames.size, 1);
		const [id, callback] = frames.entries().next().value!;
		frames.delete(id);
		await act(async () => { callback(now); });
	};
	function Probe() {
		const placement = useAnchoredPlacement({ root, anchorRef, preferredSide: "down", align: "left",
			trackAnchor: () => true,
			getAnchorRect() { reads++; return { left: x, right: x + 10, top: 10, bottom: 20 }; },
		});
		return createElement("output", null, placement?.style.left);
	}
	const transition = (type: string) => document.querySelector("header")!.dispatchEvent(
		Object.assign(new window.Event(type, { bubbles: true }), { propertyName: "transform" }));
	const invalidate = (type: string) => window.dispatchEvent(new window.Event(type));
	try {
		const { createRoot } = await import("react-dom/client");
		const app = createRoot(document.querySelector("#root")!);
		await act(async () => { app.render(createElement(StrictMode, null, createElement(Probe))); });
		assert.equal(document.querySelector("output")!.textContent, "10");
		assert.equal(frames.size, 0);
		for (const selector of ["button", "header", "aside", "[data-page-frame]"]) assert(observed.has(document.querySelector(selector)!));
		for (const invalidateOnce of [() => invalidate("scroll"), () => invalidate("resize"), resize]) {
			const before = reads;
			x++;
			invalidateOnce(); invalidateOnce();
			assert.equal(reads, before);
			await step();
			assert.equal(reads, before + 1);
			assert.equal(document.querySelector("output")!.textContent, String(x));
			assert.equal(frames.size, 0);
		}
		document.querySelector("header")!.className = "changed";
		await Promise.resolve();
		await step();
		transition("transitionrun"); transition("transitionstart");
		await step();
		transition("transitionend");
		await step();
		assert.equal(frames.size, 0);
		transition("transitionstart");
		await step(performance.now() + 451);
		assert.equal(frames.size, 0, "a missing transitionend cannot keep the loop alive");
		transition("transitionrun");
		await act(async () => { app.unmount(); });
		assert.equal(observed.size, 0);
		invalidate("scroll"); invalidate("resize"); transition("transitionrun");
		anchorRef.current.className = "after-unmount";
		await Promise.resolve();
		assert.equal(frames.size, 0);
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("session filter exposes its selection, keyboard focus and reduced motion", () => {
	const globals = globalThis as Record<string, unknown>;
	const previous = globals.React;
	globals.React = React;
	try {
		for (const kindFilter of ["teach", "practice", "all"] as const) {
			const html = renderToStaticMarkup(createElement(SessionKindFilterGroup, { kindFilter, workspace: false, setFilter() {} }));
			const { document } = parseHTML(html);
			const group = document.querySelector('[data-testid="session-kind-filter"][role="group"]')!;
			assert(group.getAttribute("aria-label"));
			assert.equal(group.querySelectorAll('button[aria-pressed="false"]').length, 2);
			assert.equal(group.querySelector('button[aria-pressed="true"]')?.getAttribute("data-testid"), `kind-filter-${kindFilter}`);
			for (const button of group.querySelectorAll("button")) {
				assert.match(button.className, /focus-visible:ring-2/);
				assert.match(button.className, /motion-reduce:transition-none/);
				assert.match(button.className, /motion-reduce:active:scale-100/);
			}
		}
	} finally {
		if (previous === undefined) delete globals.React; else globals.React = previous;
	}
});

test("capture scroll listeners are passive and removed in the same phase", () => {
	for (const name of ["anchored-popup-placement.ts", "attach-files-button.tsx", "floating-window.tsx", "selection-actions.ts"]) {
		const source = readFileSync(new URL(`../components/${name}`, import.meta.url), "utf8");
		const match = source.match(/addEventListener\("scroll", (\w+), \{ capture: true, passive: true \}\)/);
		assert(match, name);
		assert(source.includes(`removeEventListener("scroll", ${match[1]}, { capture: true })`), name);
	}
});
