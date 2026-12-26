import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import React, { act, createElement, StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { observeCodePreview } from "../components/plugin-renderers.tsx";
import { useAnchoredPlacement } from "../components/anchored-popup-placement.ts";
import { attachmentPopupPlacement, attachmentPopupWidth } from "../components/attach-files-button.tsx";
import { clearExitGhost, playExitGhost } from "../components/host-dialog.tsx";
import { FloatingWindow } from "../components/floating-window.tsx";
import { SessionKindFilterGroup, SidebarProvider } from "../components/sidebar.tsx";

test("historical editors mount one per idle frame, wait for scroll settle, and pin interaction or focus", t => {
	const { document, window } = parseHTML('<html><body><div role="log"><main></main></div></body></html>');
	const root = document.querySelector("main")!;
	const added = t.mock.method(root, "addEventListener");
	const removed = t.mock.method(root, "removeEventListener");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const frames = new Map<number, FrameRequestCallback>();
	const visibility = new Map<Element, (visible: boolean) => void>();
	const sizes = new Map<Element, (height: number) => void>();
	let serial = 0, mounts = 0, disposed = 0;
	const order: string[] = [];
	let active: Element | null = null;
	Object.defineProperty(document, "activeElement", { get: () => active });
	const values = {
		requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++serial, callback); return serial; },
		cancelAnimationFrame(id: number) { frames.delete(id); },
		IntersectionObserver: class {
			target!: Element;
			constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void, opts: IntersectionObserverInit) {
				assert.equal(opts.rootMargin, "80% 0px");
			}
			observe(target: Element) { this.target = target; visibility.set(target, isIntersecting => this.callback([{ isIntersecting }])); }
			disconnect() { visibility.delete(this.target); }
		},
		ResizeObserver: class {
			target!: Element;
			constructor(readonly callback: (entries: { contentRect: { height: number } }[]) => void) {}
			observe(target: Element) { this.target = target; sizes.set(target, height => this.callback([{ contentRect: { height } }])); }
			disconnect() { sizes.delete(this.target); }
		},
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	t.after(() => {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	});
	const blocks = Array.from({ length: 6 }, () => {
		const grid = document.createElement("div"), host = document.createElement("div"), code = document.createElement("pre");
		code.dataset.codePreview = "";
		code.textContent = "source";
		grid.append(code, host);
		root.append(grid);
		host.getBoundingClientRect = () => { order.push("read"); return { height: 215.8 } as DOMRect; };
		const close = observeCodePreview(host, code, "source", () => {
			mounts++;
			host.textContent = "editor";
			return () => { order.push("dispose"); disposed++; host.textContent = ""; };
		});
		return { host, code, close, show: visibility.get(grid)! };
	});
	function frame(callbacks = 1) {
		assert.equal(frames.size, callbacks);
		for (const [id, run] of [...frames]) if (frames.delete(id)) run(0);
	}
	assert.equal(added.mock.callCount(), 1);
	blocks[0]!.show(true);
	blocks[1]!.show(true);
	frame(); // idle initial paint: no timer tick required
	assert.equal(mounts, 1);
	root.dispatchEvent(new window.Event("scroll"));
	for (const block of blocks.slice(2)) block.show(true);
	t.mock.timers.tick(100);
	root.dispatchEvent(new window.Event("scroll"));
	blocks[5]!.show(false);
	t.mock.timers.tick(119);
	assert.equal(frames.size, 0);
	assert.equal(mounts, 1);
	t.mock.timers.tick(1);
	for (const count of [2, 3, 4, 5]) { frame(); assert.equal(mounts, count); }
	assert.equal(frames.size, 0);
	for (const resize of sizes.values()) resize(216);
	const block = blocks[0]!;
	assert.equal(block.code.hidden, false);
	frame(5);
	assert.equal(block.code.hidden, true);
	block.show(false);
	blocks[2]!.show(false);
	blocks[3]!.show(false);
	blocks[3]!.show(true); // re-entry cancels a pending exit
	assert.equal(disposed, 0);
	frame();
	assert.deepEqual(order, ["read", "read", "dispose", "dispose"]);
	assert.equal(disposed, 2);
	assert.equal(block.host.textContent, "");
	assert.equal(block.code.textContent, "source");
	assert.equal(block.code.hidden, false);
	assert.equal(block.code.style.minHeight, "216px");
	block.show(true);
	frame();
	assert.equal(mounts, 6);
	sizes.get(block.host)!(0);
	assert.equal(block.code.hidden, false);
	sizes.get(block.host)!(216);
	assert.equal(block.code.hidden, false);
	frame();
	assert.equal(block.code.hidden, true);
	assert.equal(block.code.textContent, "");
	assert.equal(block.code.style.minHeight, "");
	block.host.dispatchEvent(new window.Event("input", { bubbles: true }));
	block.host.textContent = "unsaved";
	block.show(false);
	assert.equal(block.host.textContent, "unsaved");
	active = blocks[1]!.host;
	blocks[1]!.show(false);
	assert.equal(disposed, 2);
	blocks[5]!.show(true);
	root.dispatchEvent(new window.Event("scroll"));
	for (const b of blocks) b.close();
	assert.equal(removed.mock.callCount(), 1);
	t.mock.timers.tick(120);
	assert.equal(disposed, mounts);
	assert.equal(frames.size + sizes.size + visibility.size, 0);
});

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

test("FloatingWindow tracks anchor moves with stable callbacks, intrinsic growth and untransformed root", async () => {
	const { window, document } = parseHTML(`<html><body><div id="area"></div><div id="root"></div></body></html>`);
	Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
	Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
	const frames = new Map<number, FrameRequestCallback>();
	const observed = new Map<Element, Set<{ callback: () => void }>>();
	let serial = 0;
	let anchorTop = 500;
	let contentHeight = 140;
	let placeCalls = 0;
	let activeObservers = 0;
	const values = {
		React, window, document, Element: window.Element, MutationObserver: window.MutationObserver,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++serial, callback); return serial; },
		cancelAnimationFrame(id: number) { frames.delete(id); },
		ResizeObserver: class {
			entry: { callback: () => void };
			mine = new Set<Element>();
			constructor(callback: () => void) { this.entry = { callback }; activeObservers++; }
			observe(element: Element) {
				this.mine.add(element);
				const list = observed.get(element) ?? new Set();
				list.add(this.entry);
				observed.set(element, list);
			}
			disconnect() {
				if (this.mine.size) {
					for (const element of this.mine) observed.get(element)?.delete(this.entry);
					this.mine.clear();
				}
				activeObservers = Math.max(0, activeObservers - 1);
			}
		},
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	const flushFrame = async () => {
		const entries = Array.from(frames.entries());
		frames.clear();
		await act(async () => { for (const [, callback] of entries) callback(performance.now()); });
	};
	const boxRef = { current: null as HTMLDivElement | null };
	const getAnchorRect = () => ({ left: 100, right: 200, top: anchorTop, bottom: anchorTop + 20 });
	const observeAnchor = () => ({ area: document.querySelector("#area") });
	const place = () => {
		placeCalls++;
		return anchorTop > 400
			? contentHeight > 300
				? { style: { left: 100, width: 320, bottom: 304 }, maxHeight: 400 }
				: { style: { left: 100, width: 320, top: 524 }, maxHeight: 268 }
			: { style: { left: 100, width: 320, top: 104 }, maxHeight: 688 };
	};
	function Probe({ tick }: { tick: number }) {
		return createElement(FloatingWindow, {
			boxRef, title: "Side", testId: "fw-probe", zIndex: 60,
			place, observeAnchor, getAnchorRect,
			children: () => createElement("div", { "data-side-scroll": "" },
				createElement("div", { id: "intrinsic-msg", "data-tick": tick }, "msg")),
		});
	}
	try {
		const { createRoot } = await import("react-dom/client");
		const app = createRoot(document.querySelector("#root")!);
		await act(async () => { app.render(createElement(Probe, { tick: 0 })); });
		await flushFrame();
		const box = document.querySelector<HTMLElement>('[data-testid="fw-probe"]')!;
		const surface = box.querySelector<HTMLElement>("[data-floating-surface]")!;
		const intrinsic = box.querySelector<HTMLElement>("#intrinsic-msg")!;
		assert(!box.className.includes("lh-panel-enter"), "measured root stays untransformed");
		assert(surface.className.includes("lh-panel-enter"), "inner surface animates once placed");
		assert.equal(box.style.top, "524px");
		assert(observed.get(intrinsic)?.size, "intrinsic [data-side-scroll] child is observed");

		// Unchanged rerender with stable callbacks must skip place().
		const callsBeforeNoop = placeCalls;
		await act(async () => { app.render(createElement(Probe, { tick: 1 })); });
		assert.equal(placeCalls, callsBeforeNoop);

		// Position-only anchor move (500 -> 80) with stable callbacks updates placement.
		anchorTop = 80;
		await act(async () => { app.render(createElement(Probe, { tick: 2 })); });
		assert.equal(box.style.top, "104px");
		assert(placeCalls > callsBeforeNoop);

		// Intrinsic content growth (140 -> 460) flips top -> bottom via ResizeObserver + rAF.
		anchorTop = 500;
		await act(async () => { app.render(createElement(Probe, { tick: 3 })); });
		assert.equal(box.style.top, "524px");
		contentHeight = 460;
		for (const listener of observed.get(intrinsic) ?? []) listener.callback();
		await flushFrame();
		assert.equal(box.style.bottom, "304px");
		assert.equal(box.style.top, "");

		await act(async () => { app.unmount(); });
		assert.equal(frames.size, 0);
		assert.equal(activeObservers, 0);
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("attachment popup right-edge clamp uses untransformed layout width", () => {
	const scaledPopup = { offsetWidth: 200, getBoundingClientRect: () => ({ width: 194 }) };
	const width = attachmentPopupWidth(scaledPopup);
	assert.equal(width, 200);
	const clamped = attachmentPopupPlacement({ left: 950, right: 990 }, { top: 600 }, width, { width: 1000, height: 800 });
	assert.equal(clamped.left, 792);
	const fallback = attachmentPopupWidth({ offsetWidth: 0, getBoundingClientRect: () => ({ width: 194 }) });
	assert.equal(fallback, 194);
});

test("SidebarProvider gates sidebar transitions behind a post-commit rAF", async () => {
	const { window, document } = parseHTML(`<html><body><div id="root"></div></body></html>`);
	const frames = new Map<number, FrameRequestCallback>();
	let serial = 0;
	const store = new Map<string, string>([["lh:sidebar", "0"]]);
	const values = {
		React, window, document,
		localStorage: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => { store.set(key, value); },
		},
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++serial, callback); return serial; },
		cancelAnimationFrame(id: number) { frames.delete(id); },
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	try {
		const { createRoot } = await import("react-dom/client");
		const app = createRoot(document.querySelector("#root")!);
		await act(async () => { app.render(createElement(SidebarProvider, null, createElement("span", null, "child"))); });
		const shell = document.querySelector<HTMLElement>("#root > div")!;
		assert(shell.className.includes("[&_.sidebar-motion]:transition-none"), "transitions explicitly disabled pre-rAF");
		assert(!shell.className.includes("transition-[transform,opacity]"));
		assert.equal(frames.size, 1);
		const [id, callback] = frames.entries().next().value!;
		frames.delete(id);
		await act(async () => { callback(performance.now()); });
		assert(shell.className.includes("transition-[transform,opacity]"), "transitions enabled after post-commit rAF");
		await act(async () => { app.unmount(); });

		// Unmount before rAF fires cancels the pending frame cleanly.
		const app2 = createRoot(document.querySelector("#root")!);
		await act(async () => { app2.render(createElement(SidebarProvider, null, createElement("span", null, "child"))); });
		assert.equal(frames.size, 1);
		await act(async () => { app2.unmount(); });
		assert.equal(frames.size, 0);
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("FloatingWindow keeps stateful plugin children mounted across float -> dock -> float", async () => {
	const { window, document } = parseHTML(`<html><body><div id="root"></div></body></html>`);
	const frames = new Map<number, FrameRequestCallback>();
	let serial = 0;
	Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
	Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
	Object.assign(window, {
		requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++serial, callback); return serial; },
		cancelAnimationFrame(id: number) { frames.delete(id); },
	});
	const values = {
		React, window, document, Element: window.Element, MutationObserver: window.MutationObserver,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: window.requestAnimationFrame,
		cancelAnimationFrame: window.cancelAnimationFrame,
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	let mounts = 0;
	let setDraft!: (value: string) => void;
	function StatefulChild() {
		const [draft, update] = React.useState("initial");
		setDraft = update;
		React.useEffect(() => { mounts++; }, []);
		return createElement("output", { id: "plugin-draft" }, draft);
	}
	const boxRef = { current: null as HTMLDivElement | null };
	const place = () => ({ style: { left: 40, top: 40, width: 320 }, maxHeight: 400 });
	function Probe({ docked }: { docked: boolean }) {
		return createElement(FloatingWindow, {
			boxRef, title: "Plugin", testId: "fw-pin-probe", zIndex: 60, docked, place,
			children: () => createElement(React.Fragment, null,
				!docked && createElement("div", { id: "fake-header" }, "Header"),
				createElement("div", { id: "plugin-body" }, createElement(StatefulChild))),
		});
	}
	try {
		const { createRoot } = await import("react-dom/client");
		const app = createRoot(document.querySelector("#root")!);
		await act(async () => { app.render(createElement(Probe, { docked: false })); });
		assert.equal(mounts, 1);
		assert(document.querySelector<HTMLElement>('[data-testid="fw-pin-probe"]')!.className.includes("overflow-visible"));
		await act(async () => { setDraft("unsaved edit"); });
		assert.equal(document.querySelector("#plugin-draft")!.textContent, "unsaved edit");

		await act(async () => { app.render(createElement(Probe, { docked: true })); });
		assert.equal(mounts, 1, "float -> dock must not remount children");
		assert.equal(document.querySelector("#plugin-draft")!.textContent, "unsaved edit");
		assert(document.querySelector<HTMLElement>('[data-testid="fw-pin-probe"]')!.className.includes("overflow-hidden"));

		await act(async () => { app.render(createElement(Probe, { docked: false })); });
		assert.equal(mounts, 1, "dock -> float must not remount children");
		assert.equal(document.querySelector("#plugin-draft")!.textContent, "unsaved edit");
		assert(document.querySelector<HTMLElement>('[data-testid="fw-pin-probe"]')!.className.includes("overflow-visible"));

		await act(async () => { app.unmount(); });
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("playExitGhost restores root and descendant scroll offsets after appending to host", () => {
	const { window, document } = parseHTML(`<html><body><div id="host"><div id="dialog"><div class="inner"></div></div></div></body></html>`);
	Object.assign(window, { matchMedia: () => ({ matches: false }) });
	const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { value: window, configurable: true });
	try {
		const host = document.querySelector<HTMLElement>("#host")!;
		const dialog = document.querySelector<HTMLElement>("#dialog")!;
		const inner = document.querySelector<HTMLElement>(".inner")!;
		Object.defineProperty(dialog, "isConnected", { value: true, configurable: true });
		Object.defineProperty(host, "isConnected", { value: true, configurable: true });
		dialog.scrollTop = 120;
		dialog.scrollLeft = 12;
		inner.scrollTop = 340;

		const events: string[] = [];
		const origAppend = host.appendChild.bind(host);
		host.appendChild = ((node: Node) => {
			events.push("append");
			const out = origAppend(node);
			const ghost = node as HTMLElement;
			// Track writes made AFTER append (connected DOM accepts scrollTop).
			let cloneTop = 0;
			let cloneLeft = 0;
			Object.defineProperty(ghost, "scrollTop", {
				configurable: true,
				get: () => cloneTop,
				set: (v: number) => { events.push(`rootTop:${v}`); cloneTop = v; },
			});
			Object.defineProperty(ghost, "scrollLeft", {
				configurable: true,
				get: () => cloneLeft,
				set: (v: number) => { events.push(`rootLeft:${v}`); cloneLeft = v; },
			});
			const cloneInner = ghost.querySelector<HTMLElement>(".inner")!;
			let innerTop = 0;
			Object.defineProperty(cloneInner, "scrollTop", {
				configurable: true,
				get: () => innerTop,
				set: (v: number) => { events.push(`innerTop:${v}`); innerTop = v; },
			});
			return out;
		}) as typeof host.appendChild;

		playExitGhost(dialog, "lh-menu-exit", 110, "scroll-ghost");
		assert.deepEqual(events, ["append", "rootTop:120", "rootLeft:12", "innerTop:340"]);
		const ghost = host.querySelector<HTMLElement>('[data-exit-owner="scroll-ghost"]')!;
		assert.equal(ghost.scrollTop, 120);
		assert.equal(ghost.scrollLeft, 12);
		assert.equal(ghost.querySelector<HTMLElement>(".inner")!.scrollTop, 340);
		clearExitGhost("scroll-ghost");
		assert.equal(host.querySelector('[data-exit-owner="scroll-ghost"]'), null);
	} finally {
		if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow); else Reflect.deleteProperty(globalThis, "window");
	}
});
