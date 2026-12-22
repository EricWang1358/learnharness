import React, { act, useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

const dom = parseHTML("<!doctype html><html><body></body></html>");
Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat" });
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	Element: dom.window.Element,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	getComputedStyle: (el: HTMLElement) => ({
		display: el.style.display || "block",
		visibility: el.style.visibility || "visible",
		opacity: el.style.opacity || "1",
		overflowY: el.style.overflowY || "visible",
	}),
});

const {
	captureReadingAnchor,
	createZoomStepAccumulator,
	isZoomTargetAllowed,
	isZoomWheelEvent,
	restoreReadingAnchor,
	useSessionTextZoom,
} = await import("../components/session-text-zoom.ts");
const { PROSE_FONT_MIN, PROSE_FONT_MAX } = await import("../src/core/settings.ts");

function wheelEvent(init: {
	ctrlKey?: boolean;
	altKey?: boolean;
	metaKey?: boolean;
	deltaX?: number;
	deltaY?: number;
	deltaMode?: number;
}) {
	return new dom.window.Event("wheel", { bubbles: true, cancelable: true }) as WheelEvent;
}

function dispatchWheelW3C(
	target: Element,
	ancestorsRootDown: readonly Element[],
	init: {
		ctrlKey?: boolean;
		altKey?: boolean;
		metaKey?: boolean;
		deltaX?: number;
		deltaY?: number;
		deltaMode?: number;
	},
) {
	// linkedom fires capture listeners in bubble order without honoring stopPropagation.
	// Simulate W3C capture (root -> target) then bubble (target -> root) against the
	// actual listeners registered on each element so preemption is genuinely tested.
	const event = wheelEvent(init);
	Object.assign(event, {
		ctrlKey: init.ctrlKey ?? false,
		altKey: init.altKey ?? false,
		metaKey: init.metaKey ?? false,
		deltaX: init.deltaX ?? 0,
		deltaY: init.deltaY ?? 0,
		deltaMode: init.deltaMode ?? 0,
		target,
	});
	let stopped = false;
	const origStop = event.stopPropagation.bind(event);
	event.stopPropagation = () => {
		stopped = true;
		origStop();
	};
	const invokePhase = (el: Element, capture: boolean) => {
		const list = (el as unknown as { __zoomTestListeners?: Array<{ type: string; fn: EventListener; capture: boolean }> }).__zoomTestListeners ?? [];
		for (const entry of [...list]) {
			if (entry.type === "wheel" && entry.capture === capture) {
				entry.fn(event);
			}
		}
	};
	for (const el of ancestorsRootDown) {
		if (stopped) break;
		invokePhase(el, true);
	}
	if (!stopped) {
		for (const el of [...ancestorsRootDown].reverse()) {
			if (stopped) break;
			invokePhase(el, false);
		}
	}
	return { event, prevented: event.defaultPrevented, stopped };
}

function trackListeners(el: Element) {
	const records: Array<{ type: string; fn: EventListener; capture: boolean; passive?: boolean }> = [];
	const removed: Array<{ type: string; fn: EventListener; capture: boolean }> = [];
	(el as unknown as { __zoomTestListeners: typeof records }).__zoomTestListeners = records;
	const origAdd = el.addEventListener.bind(el);
	const origRemove = el.removeEventListener.bind(el);
	el.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
		const capture = typeof options === "boolean" ? options : !!options?.capture;
		const passive = typeof options === "object" ? options?.passive : undefined;
		const listener = typeof fn === "function" ? fn : fn.handleEvent.bind(fn);
		records.push({ type, fn: listener, capture, passive });
		return origAdd(type, fn, options);
	}) as typeof el.addEventListener;
	el.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
		const capture = typeof options === "boolean" ? options : !!options?.capture;
		const listener = typeof fn === "function" ? fn : fn.handleEvent.bind(fn);
		removed.push({ type, fn: listener, capture });
		const idx = records.findIndex((r) => r.type === type && r.capture === capture);
		if (idx >= 0) records.splice(idx, 1);
		return origRemove(type, fn, options);
	}) as typeof el.removeEventListener;
	return { records, removed };
}

function mount(node: React.ReactElement) {
	const container = dom.document.createElement("div");
	dom.document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(node);
	});
	return {
		container,
		rerender(next: React.ReactElement) {
			act(() => {
				root.render(next);
			});
		},
		unmount() {
			act(() => {
				root.unmount();
			});
			container.remove();
		},
	};
}

function createViewportLayout(options: {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
	viewportTop?: number;
	isAtBottom: boolean;
	escapedFromLock: boolean;
	elementTops: Map<Element, { top: number; height: number }>;
}) {
	const viewport = dom.document.createElement("div");
	viewport.setAttribute("data-testid", "transcript-viewport");
	const column = dom.document.createElement("div");
	column.setAttribute("data-session-find-root", "");
	viewport.appendChild(column);

	const layout = {
		scrollTop: options.scrollTop,
		scrollHeight: options.scrollHeight,
		clientHeight: options.clientHeight,
		viewportTop: options.viewportTop ?? 0,
		isAtBottom: options.isAtBottom,
		escapedFromLock: options.escapedFromLock,
		writes: [] as number[],
		elementTops: options.elementTops,
	};

	const patchRect = (el: HTMLElement, read: () => { top: number; height: number }) => {
		Object.defineProperty(el, "getBoundingClientRect", {
			configurable: true,
			value: () => {
				const { top, height } = read();
				return {
					x: 0,
					y: top,
					left: 0,
					top,
					right: 600,
					bottom: top + height,
					width: 600,
					height,
					toJSON() {},
				};
			},
		});
	};

	Object.defineProperty(viewport, "scrollTop", {
		configurable: true,
		get: () => layout.scrollTop,
		set: (v: number) => {
			layout.scrollTop = v;
		},
	});
	Object.defineProperty(viewport, "scrollHeight", {
		configurable: true,
		get: () => layout.scrollHeight,
	});
	Object.defineProperty(viewport, "clientHeight", {
		configurable: true,
		get: () => layout.clientHeight,
	});
	patchRect(viewport, () => ({ top: layout.viewportTop, height: layout.clientHeight }));

	const scrollContext = {
		scrollRef: { current: viewport },
		state: {
			get isAtBottom() {
				return layout.isAtBottom;
			},
			get escapedFromLock() {
				return layout.escapedFromLock;
			},
			get scrollTop() {
				return layout.scrollTop;
			},
			set scrollTop(v: number) {
				layout.writes.push(v);
				layout.scrollTop = v;
			},
			get calculatedTargetScrollTop() {
				return Math.max(layout.scrollHeight - 1 - layout.clientHeight, 0);
			},
		},
	};

	const addBlock = (tag: string, attrs: Record<string, string>, top: number, height: number, parent: HTMLElement = column) => {
		const el = dom.document.createElement(tag);
		for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
		layout.elementTops.set(el, { top, height });
		patchRect(el, () => layout.elementTops.get(el) ?? { top: 0, height: 0 });
		parent.appendChild(el);
		return el;
	};

	return { viewport, column, layout, scrollContext, addBlock };
}

describe("session-text-zoom pure helpers", () => {
	it("accepts only Ctrl+vertical wheel events without Alt/Meta", () => {
		assert.equal(isZoomWheelEvent({ ctrlKey: true, altKey: false, metaKey: false, deltaX: 0, deltaY: -100 }), true);
		assert.equal(isZoomWheelEvent({ ctrlKey: true, altKey: false, metaKey: false, deltaX: 20, deltaY: 80 }), true);
		assert.equal(isZoomWheelEvent({ ctrlKey: false, altKey: false, metaKey: false, deltaX: 0, deltaY: -100 }), false);
		assert.equal(isZoomWheelEvent({ ctrlKey: true, altKey: true, metaKey: false, deltaX: 0, deltaY: -100 }), false);
		assert.equal(isZoomWheelEvent({ ctrlKey: true, altKey: false, metaKey: true, deltaX: 0, deltaY: -100 }), false);
		assert.equal(isZoomWheelEvent({ ctrlKey: true, altKey: false, metaKey: false, deltaX: 50, deltaY: 0 }), false);
		assert.equal(isZoomWheelEvent({ ctrlKey: true, altKey: false, metaKey: false, deltaX: 80, deltaY: 20 }), false);
	});

	it("accumulates trackpad fractions across IEEE-754 decimals and resets on reverse/idle", () => {
		const acc = createZoomStepAccumulator();
		// 10 x -10px = +100px = +1 step despite 0.1 floating-point sum being 0.9999999999999999
		for (let i = 0; i < 9; i++) {
			assert.equal(acc.push({ deltaMode: 0, deltaY: -10 }, 1000 + i * 20), 0);
		}
		assert.equal(acc.push({ deltaMode: 0, deltaY: -10 }, 1200), 1);

		// Line mode: 3 lines = 1 notch, 1 line x 3 = 1 step
		assert.equal(acc.push({ deltaMode: 1, deltaY: -3 }, 1250), 1);
		assert.equal(acc.push({ deltaMode: 1, deltaY: 1 }, 1300), 0);
		assert.equal(acc.push({ deltaMode: 1, deltaY: 1 }, 1320), 0);
		assert.equal(acc.push({ deltaMode: 1, deltaY: 1 }, 1340), -1);

		// Page mode
		assert.equal(acc.push({ deltaMode: 2, deltaY: -1 }, 1380), 1);

		// Direction reversal clears stale remainder immediately
		assert.equal(acc.push({ deltaMode: 0, deltaY: -60 }, 2000), 0);
		assert.equal(acc.push({ deltaMode: 0, deltaY: 40 }, 2020), 0);
		assert.equal(acc.push({ deltaMode: 0, deltaY: 60 }, 2040), -1);

		// Idle timeout clears stale remainder
		assert.equal(acc.push({ deltaMode: 0, deltaY: -60 }, 3000), 0);
		assert.equal(acc.push({ deltaMode: 0, deltaY: -50 }, 3500), 0);
		assert.equal(acc.push({ deltaMode: 0, deltaY: -50 }, 3520), 1);
	});

	it("filters excluded diagrams, previews, dialogs, menus, iframes, canvases, and stats chrome", () => {
		const root = dom.document.createElement("div");
		const prose = dom.document.createElement("p");
		const textNode = dom.document.createTextNode("hello");
		prose.appendChild(textNode);
		root.appendChild(prose);
		assert.equal(isZoomTargetAllowed(prose, root), true);
		assert.equal(isZoomTargetAllowed(textNode, root), true);

		const excludedSpecs: Array<[string, Record<string, string>]> = [
			["button", { "data-testid": "plan-marginalia" }],
			["button", { "data-testid": "plan-block-full" }],
			["div", { "data-testid": "md-mermaid" }],
			["div", { "data-streamdown": "mermaid" }],
			["div", { "data-testid": "demo-card" }],
			["figure", { "data-testid": "image-card" }],
			["div", { "data-testid": "visual-card" }],
			["div", { "data-testid": "mermaid-overlay" }],
			["div", { "data-testid": "plan-popup" }],
			["div", { "data-testid": "stats-bar" }],
			["div", { "data-testid": "side-thread" }],
			["div", { "data-testid": "chain-table-overlay" }],
			["div", { "data-lh-menu": "" }],
			["div", { "data-radix-popper-content-wrapper": "" }],
			["div", { role: "dialog" }],
			["div", { role: "menu" }],
			["div", { "data-zoom-exclude": "" }],
			["iframe", {}],
			["canvas", {}],
		];

		for (const [tag, attrs] of excludedSpecs) {
			const container = dom.document.createElement(tag);
			for (const [k, v] of Object.entries(attrs)) container.setAttribute(k, v);
			const child = dom.document.createElement("span");
			container.appendChild(child);
			root.appendChild(container);
			assert.equal(
				isZoomTargetAllowed(child, root),
				false,
				`expected ${tag} ${JSON.stringify(attrs)} to be excluded`,
			);
		}
	});
});

describe("useSessionTextZoom binding, preemption, boundaries, and anchors", () => {
	function Harness({
		fontSize,
		onAdjust,
		zoomAtRef,
		bindKey,
		rootOverride,
		setup,
	}: {
		fontSize: number;
		onAdjust: (steps: number) => void;
		zoomAtRef?: React.RefObject<number>;
		bindKey?: unknown;
		rootOverride?: HTMLElement | null;
		setup: {
			root: HTMLElement;
			scrollContext: Parameters<typeof captureReadingAnchor>[0];
			column: HTMLElement;
			allowTarget: (el: Element) => boolean;
		};
	}) {
		const rootRef = useRef<HTMLElement | null>(rootOverride === undefined ? setup.root : rootOverride);
		const columnRef = useRef<HTMLElement | null>(setup.column);
		rootRef.current = rootOverride === undefined ? setup.root : rootOverride;
		columnRef.current = setup.column;
		useSessionTextZoom({
			rootRef,
			allowTarget: setup.allowTarget,
			scrollContext: setup.scrollContext,
			columnRef,
			zoomAtRef,
			bindKey,
			fontSize,
			adjustFontSize: onAdjust,
		});
		return null;
	}

	function buildSessionTree(opts?: {
		scrollTop?: number;
		scrollHeight?: number;
		clientHeight?: number;
		isAtBottom?: boolean;
		escapedFromLock?: boolean;
	}) {
		const outer = dom.document.createElement("div");
		const conversationRoot = dom.document.createElement("div");
		conversationRoot.setAttribute("role", "log");
		const { viewport, column, layout, scrollContext, addBlock } = createViewportLayout({
			scrollTop: opts?.scrollTop ?? 400,
			scrollHeight: opts?.scrollHeight ?? 2000,
			clientHeight: opts?.clientHeight ?? 600,
			isAtBottom: opts?.isAtBottom ?? false,
			escapedFromLock: opts?.escapedFromLock ?? true,
			elementTops: new Map(),
		});
		const row = addBlock("div", { "data-transcript-row": "" }, -200, 900);
		const p1 = addBlock("p", {}, -150, 120, row);
		const p2 = addBlock("p", {}, 120, 100, row);
		const mermaid = addBlock("div", { "data-testid": "md-mermaid" }, 240, 200, row);
		const mermaidChild = dom.document.createElement("span");
		mermaid.appendChild(mermaidChild);

		const dockBlock = dom.document.createElement("div");
		const dockViewport = dom.document.createElement("div");
		dockViewport.setAttribute("data-dock-viewport", "");
		const composer = dom.document.createElement("div");
		composer.setAttribute("data-testid", "composer");
		const textarea = dom.document.createElement("textarea");
		composer.appendChild(textarea);
		const questionDock = dom.document.createElement("div");
		questionDock.setAttribute("data-testid", "question-dock");
		dockViewport.append(composer, questionDock);
		const marginalia = dom.document.createElement("button");
		marginalia.setAttribute("data-testid", "plan-marginalia");
		const statsBar = dom.document.createElement("div");
		statsBar.setAttribute("data-testid", "stats-bar");
		dockBlock.append(dockViewport, marginalia, statsBar);

		const outsideSidebar = dom.document.createElement("aside");
		conversationRoot.append(viewport, dockBlock);
		outer.append(outsideSidebar, conversationRoot);
		dom.document.body.appendChild(outer);

		const allowTarget = (el: Element) => {
			if (viewport.contains(el)) return true;
			const dock = el.closest("[data-dock-viewport]");
			return !!dock && conversationRoot.contains(dock);
		};

		return {
			outer,
			conversationRoot,
			viewport,
			column,
			layout,
			scrollContext,
			p1,
			p2,
			mermaidChild,
			dockBlock,
			textarea,
			questionDock,
			marginalia,
			statsBar,
			outsideSidebar,
			allowTarget,
			cleanup: () => outer.remove(),
		};
	}

	it("binds capture non-passive, preempts stick-to-bottom and dock forwarding, lets plain wheel and exclusions pass, and cleans up on unmount", () => {
		const tree = buildSessionTree();
		const rootTracked = trackListeners(tree.conversationRoot);
		const vpTracked = trackListeners(tree.viewport);
		const dockTracked = trackListeners(tree.dockBlock);
		trackListeners(tree.outsideSidebar);
		const stepsSeen: number[] = [];
		const zoomAtRef = { current: 0 };
		let viewportBubbleWheel = 0;
		let dockBubbleWheel = 0;
		tree.viewport.addEventListener("wheel", () => viewportBubbleWheel++, { passive: true });
		tree.dockBlock.addEventListener("wheel", () => dockBubbleWheel++, { passive: false });

		const mounted = mount(
			<Harness
				fontSize={16}
				onAdjust={(s) => stepsSeen.push(s)}
				zoomAtRef={zoomAtRef}
				setup={{
					root: tree.conversationRoot,
					scrollContext: tree.scrollContext,
					column: tree.column,
					allowTarget: tree.allowTarget,
				}}
			/>,
		);

		try {
			// Verify exact native listener registration options
			const wheelListener = rootTracked.records.find((r) => r.type === "wheel");
			assert.ok(wheelListener, "expected wheel listener on conversation root");
			assert.equal(wheelListener.capture, true);
			assert.equal(wheelListener.passive, false);
			assert.equal(vpTracked.records.length, 1);
			assert.equal(dockTracked.records.length, 1);

			// Prose Ctrl+wheel up -> zoom in, preempt bubble handlers
			const r1 = dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 });
			assert.equal(r1.prevented, true);
			assert.equal(r1.stopped, true);
			assert.deepEqual(stepsSeen, [1]);
			assert.equal(viewportBubbleWheel, 0);
			assert.ok(zoomAtRef.current > 0);

			// Composer Ctrl+wheel down -> zoom out, preempt forwardDockWheel
			const r2 = dispatchWheelW3C(tree.textarea, [tree.conversationRoot, tree.dockBlock, tree.textarea], { ctrlKey: true, deltaY: 100 });
			assert.equal(r2.prevented, true);
			assert.equal(r2.stopped, true);
			assert.deepEqual(stepsSeen, [1, -1]);
			assert.equal(dockBubbleWheel, 0);

			// Question dock Ctrl+wheel up -> zoom in
			const r3 = dispatchWheelW3C(tree.questionDock, [tree.conversationRoot, tree.dockBlock, tree.questionDock], { ctrlKey: true, deltaY: -100 });
			assert.equal(r3.prevented, true);
			assert.equal(r3.stopped, true);
			assert.deepEqual(stepsSeen, [1, -1, 1]);

			// Ordinary wheel passes through untouched
			const plain = dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: false, deltaY: -100 });
			assert.equal(plain.prevented, false);
			assert.equal(viewportBubbleWheel, 1);
			const plainDock = dispatchWheelW3C(tree.textarea, [tree.conversationRoot, tree.dockBlock, tree.textarea], { ctrlKey: false, deltaY: 100 });
			assert.equal(plainDock.prevented, false);
			assert.equal(dockBubbleWheel, 1);

			// Excluded inline mermaid, plan marginalia, stats bar, and outside sidebar pass through
			assert.equal(dispatchWheelW3C(tree.mermaidChild, [tree.conversationRoot, tree.viewport, tree.mermaidChild], { ctrlKey: true, deltaY: -100 }).prevented, false);
			assert.equal(viewportBubbleWheel, 2);
			assert.equal(dispatchWheelW3C(tree.marginalia, [tree.conversationRoot, tree.dockBlock, tree.marginalia], { ctrlKey: true, deltaY: -100 }).prevented, false);
			assert.equal(dockBubbleWheel, 2);
			assert.equal(dispatchWheelW3C(tree.statsBar, [tree.conversationRoot, tree.dockBlock, tree.statsBar], { ctrlKey: true, deltaY: -100 }).prevented, false);
			assert.equal(dockBubbleWheel, 3);
			assert.equal(dispatchWheelW3C(tree.outsideSidebar, [tree.outsideSidebar], { ctrlKey: true, deltaY: -100 }).prevented, false);
			assert.deepEqual(stepsSeen, [1, -1, 1]);

			// Unmount removes listener with capture: true
			mounted.unmount();
			const removedWheel = rootTracked.removed.find((r) => r.type === "wheel");
			assert.ok(removedWheel);
			assert.equal(removedWheel.capture, true);
			assert.equal(rootTracked.records.length, 0);
			const afterUnmount = dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 });
			assert.equal(afterUnmount.prevented, false);
			assert.equal(viewportBubbleWheel, 3);
			assert.deepEqual(stepsSeen, [1, -1, 1]);
		} finally {
			tree.cleanup();
		}
	});

	it("rebinds cleanly when bindKey resolves a delayed StickToBottom wrapper ref", () => {
		const tree = buildSessionTree();
		const rootTracked = trackListeners(tree.conversationRoot);
		const stepsSeen: number[] = [];
		const mounted = mount(
			<Harness
				fontSize={16}
				onAdjust={(s) => stepsSeen.push(s)}
				rootOverride={null}
				bindKey={null}
				setup={{
					root: tree.conversationRoot,
					scrollContext: tree.scrollContext,
					column: tree.column,
					allowTarget: tree.allowTarget,
				}}
			/>,
		);
		try {
			assert.equal(rootTracked.records.length, 0);
			mounted.rerender(
				<Harness
					fontSize={16}
					onAdjust={(s) => stepsSeen.push(s)}
					rootOverride={tree.conversationRoot}
					bindKey={tree.viewport}
					setup={{
						root: tree.conversationRoot,
						scrollContext: tree.scrollContext,
						column: tree.column,
						allowTarget: tree.allowTarget,
					}}
				/>,
			);
			assert.equal(rootTracked.records.length, 1);
			assert.equal(dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 }).prevented, true);
			assert.deepEqual(stepsSeen, [1]);
		} finally {
			mounted.unmount();
			tree.cleanup();
		}
	});

	it("blocks browser zoom and dock forwarding at 12px and 48px boundaries without calling adjust and resets accumulator", () => {
		const tree = buildSessionTree();
		trackListeners(tree.conversationRoot);
		let dockBubbleWheel = 0;
		tree.dockBlock.addEventListener("wheel", () => dockBubbleWheel++, { passive: false });
		trackListeners(tree.dockBlock);
		let stepsSeen: number[] = [];
		const zoomAtRef = { current: 0 };

		const mounted = mount(
			<Harness
				fontSize={PROSE_FONT_MIN}
				onAdjust={(s) => stepsSeen.push(s)}
				zoomAtRef={zoomAtRef}
				setup={{
					root: tree.conversationRoot,
					scrollContext: tree.scrollContext,
					column: tree.column,
					allowTarget: tree.allowTarget,
				}}
			/>,
		);

		try {
			// Shrinking past minimum prevents default page zoom and blocks dock forwarding
			const atMin = dispatchWheelW3C(tree.textarea, [tree.conversationRoot, tree.dockBlock, tree.textarea], { ctrlKey: true, deltaY: 100 });
			assert.equal(atMin.prevented, true);
			assert.equal(atMin.stopped, true);
			assert.equal(dockBubbleWheel, 0);
			assert.deepEqual(stepsSeen, []);
			assert.equal(zoomAtRef.current, 0);

			// Reversing immediately works with no leftover negative accumulator
			const reverseUp = dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 });
			assert.equal(reverseUp.prevented, true);
			assert.deepEqual(stepsSeen, [1]);
			assert.ok(zoomAtRef.current > 0);

			// Growing past maximum prevents default page zoom and skips adjust
			zoomAtRef.current = 0;
			stepsSeen = [];
			mounted.rerender(
				<Harness
					fontSize={PROSE_FONT_MAX}
					onAdjust={(s) => stepsSeen.push(s)}
					zoomAtRef={zoomAtRef}
					setup={{
						root: tree.conversationRoot,
						scrollContext: tree.scrollContext,
						column: tree.column,
						allowTarget: tree.allowTarget,
					}}
				/>,
			);
			const atMax = dispatchWheelW3C(tree.textarea, [tree.conversationRoot, tree.dockBlock, tree.textarea], { ctrlKey: true, deltaY: -100 });
			assert.equal(atMax.prevented, true);
			assert.equal(atMax.stopped, true);
			assert.equal(dockBubbleWheel, 0);
			assert.deepEqual(stepsSeen, []);
			assert.equal(zoomAtRef.current, 0);
		} finally {
			mounted.unmount();
			tree.cleanup();
		}
	});

	it("does not intercept while a foreground dialog is surfaced", () => {
		const tree = buildSessionTree();
		trackListeners(tree.conversationRoot);
		const dialog = dom.document.createElement("div");
		dialog.setAttribute("role", "dialog");
		tree.outer.appendChild(dialog);
		const stepsSeen: number[] = [];

		const mounted = mount(
			<Harness
				fontSize={16}
				onAdjust={(s) => stepsSeen.push(s)}
				setup={{
					root: tree.conversationRoot,
					scrollContext: tree.scrollContext,
					column: tree.column,
					allowTarget: tree.allowTarget,
				}}
			/>,
		);

		try {
			const res = dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 });
			assert.equal(res.prevented, false);
			assert.deepEqual(stepsSeen, []);
		} finally {
			mounted.unmount();
			tree.cleanup();
		}
	});

	it("keeps the reading paragraph anchored mid-transcript, including when zooming from the dock or escaped near bottom", () => {
		const tree = buildSessionTree({
			scrollTop: 1360, // 40px from bottom (within near-bottom 70px), but escapedFromLock: true
			scrollHeight: 2000,
			clientHeight: 600,
			isAtBottom: true,
			escapedFromLock: true,
		});
		trackListeners(tree.conversationRoot);

		const mounted = mount(
			<Harness
				fontSize={16}
				onAdjust={() => {}}
				setup={{
					root: tree.conversationRoot,
					scrollContext: tree.scrollContext,
					column: tree.column,
					allowTarget: tree.allowTarget,
				}}
			/>,
		);

		try {
			// Zoom in over p2 (currently at viewport offset 120); must NOT snap to bottom
			dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 });
			tree.layout.scrollHeight = 2300;
			tree.layout.elementTops.set(tree.p2, { top: 165, height: 112 });

			mounted.rerender(
				<Harness
					fontSize={17}
					onAdjust={() => {}}
					setup={{
						root: tree.conversationRoot,
						scrollContext: tree.scrollContext,
						column: tree.column,
						allowTarget: tree.allowTarget,
					}}
				/>,
			);
			assert.equal(tree.layout.scrollTop, 1405);

			// Zooming while hovering the composer dock picks the first visible block (p2)
			dispatchWheelW3C(tree.textarea, [tree.conversationRoot, tree.dockBlock, tree.textarea], { ctrlKey: true, deltaY: 100 });
			tree.layout.scrollHeight = 1900;
			tree.layout.elementTops.set(tree.p2, { top: 90, height: 100 });
			mounted.rerender(
				<Harness
					fontSize={16}
					onAdjust={() => {}}
					setup={{
						root: tree.conversationRoot,
						scrollContext: tree.scrollContext,
						column: tree.column,
						allowTarget: tree.allowTarget,
					}}
				/>,
			);
			// delta = 90 - 165 = -75, clamped to new maxScroll 1300
			assert.equal(tree.layout.scrollTop, 1300);
		} finally {
			mounted.unmount();
			tree.cleanup();
		}
	});

	it("keeps pinned to the bottom when zooming while following at the bottom", () => {
		const tree = buildSessionTree({
			scrollTop: 1399,
			scrollHeight: 2000,
			clientHeight: 600,
			isAtBottom: true,
			escapedFromLock: false,
		});
		trackListeners(tree.conversationRoot);

		const mounted = mount(
			<Harness
				fontSize={16}
				onAdjust={() => {}}
				setup={{
					root: tree.conversationRoot,
					scrollContext: tree.scrollContext,
					column: tree.column,
					allowTarget: tree.allowTarget,
				}}
			/>,
		);

		try {
			// Zoom in while at bottom
			dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: -100 });
			// Content grows to 2280 -> calculatedTargetScrollTop = 2280 - 1 - 600 = 1679
			tree.layout.scrollHeight = 2280;

			mounted.rerender(
				<Harness
					fontSize={17}
					onAdjust={() => {}}
					setup={{
						root: tree.conversationRoot,
						scrollContext: tree.scrollContext,
						column: tree.column,
						allowTarget: tree.allowTarget,
					}}
				/>,
			);

			assert.equal(tree.layout.scrollTop, 1679);
			assert.deepEqual(tree.layout.writes, [1679]);

			// Zoom out while still at bottom -> content shrinks to 1900 -> target 1299
			dispatchWheelW3C(tree.p2, [tree.conversationRoot, tree.viewport, tree.p2], { ctrlKey: true, deltaY: 100 });
			tree.layout.scrollHeight = 1900;

			mounted.rerender(
				<Harness
					fontSize={16}
					onAdjust={() => {}}
					setup={{
						root: tree.conversationRoot,
						scrollContext: tree.scrollContext,
						column: tree.column,
						allowTarget: tree.allowTarget,
					}}
				/>,
			);

			assert.equal(tree.layout.scrollTop, 1299);
		} finally {
			mounted.unmount();
			tree.cleanup();
		}
	});

	it("falls back to proportional scroll ratio when an anchored element detaches and clamps to 0 on shrink", () => {
		const tree = buildSessionTree({
			scrollTop: 700,
			scrollHeight: 2000,
			clientHeight: 600,
			isAtBottom: false,
			escapedFromLock: true,
		});
		const anchor = captureReadingAnchor(tree.scrollContext, tree.column, tree.p2);
		assert.ok(anchor && anchor.mode === "element");
		tree.p2.remove();
		tree.layout.scrollHeight = 2600; // maxScroll = 2000; ratio = 700 / 1400 = 0.5 -> 1000
		restoreReadingAnchor(tree.scrollContext, anchor);
		assert.equal(tree.layout.scrollTop, 1000);

		tree.layout.scrollHeight = 400; // shorter than clientHeight (600) -> maxScroll = 0
		restoreReadingAnchor(tree.scrollContext, anchor);
		assert.equal(tree.layout.scrollTop, 0);
		tree.cleanup();
	});

	it("bounds dock-wheel anchor lookup to O(log n) reads in long transcripts and prefers hit-testing when available", () => {
		const { viewport, column, layout, scrollContext, addBlock } = createViewportLayout({
			scrollTop: 15000,
			scrollHeight: 50000,
			clientHeight: 600,
			isAtBottom: false,
			escapedFromLock: true,
			elementTops: new Map(),
		});
		let rectReads = 0;
		const rows: HTMLElement[] = [];
		for (let i = 0; i < 500; i++) {
			const top = (i - 150) * 100;
			const row = addBlock("div", { "data-transcript-row": "" }, top, 100);
			const origGetRect = row.getBoundingClientRect;
			Object.defineProperty(row, "getBoundingClientRect", {
				configurable: true,
				value: () => {
					rectReads++;
					return origGetRect.call(row);
				},
			});
			rows.push(row);
		}
		const targetRow = rows[150]!;
		const dockTarget = dom.document.createElement("textarea");

		// Binary search fallback when elementsFromPoint is unavailable
		const fallbackAnchor = captureReadingAnchor(scrollContext, column, dockTarget);
		assert.ok(fallbackAnchor && fallbackAnchor.mode === "element");
		assert.equal(fallbackAnchor.element, targetRow);
		assert.ok(rectReads < 30, `expected bounded O(log n) rect reads, got ${rectReads}`);

		// Hit-test path avoids even binary-searching rows
		const origElementsFromPoint = (dom.document as { elementsFromPoint?: (x: number, y: number) => Element[] }).elementsFromPoint;
		rectReads = 0;
		(dom.document as { elementsFromPoint?: (x: number, y: number) => Element[] }).elementsFromPoint = () => [targetRow];
		try {
			const hitAnchor = captureReadingAnchor(scrollContext, column, dockTarget);
			assert.ok(hitAnchor && hitAnchor.mode === "element");
			assert.equal(hitAnchor.element, targetRow);
			assert.ok(rectReads <= 2, `expected hit-test to avoid scanning rows, got ${rectReads}`);
		} finally {
			if (origElementsFromPoint) (dom.document as { elementsFromPoint?: typeof origElementsFromPoint }).elementsFromPoint = origElementsFromPoint;
			else delete (dom.document as { elementsFromPoint?: unknown }).elementsFromPoint;
		}
		assert.ok(viewport.parentElement === null || layout.scrollHeight === 50000);
	});

	it("works on a standalone session composer shell without scroll context (empty session / /chat/new)", () => {
		const page = dom.document.createElement("div");
		const header = dom.document.createElement("header");
		const shell = dom.document.createElement("div");
		shell.setAttribute("data-attachment-composer", "");
		const input = dom.document.createElement("div");
		input.setAttribute("role", "textbox");
		shell.appendChild(input);
		page.append(header, shell);
		dom.document.body.appendChild(page);
		trackListeners(shell);
		trackListeners(header);

		const steps: number[] = [];
		function ComposerOnly() {
			const ref = useRef<HTMLElement | null>(shell);
			useSessionTextZoom({
				rootRef: ref,
				fontSize: 16,
				adjustFontSize: (s) => steps.push(s),
			});
			return null;
		}
		const mounted = mount(<ComposerOnly />);
		try {
			const inside = dispatchWheelW3C(input, [shell, input], { ctrlKey: true, deltaY: -100 });
			assert.equal(inside.prevented, true);
			assert.equal(inside.stopped, true);
			assert.deepEqual(steps, [1]);

			const outside = dispatchWheelW3C(header, [header], { ctrlKey: true, deltaY: -100 });
			assert.equal(outside.prevented, false);
			assert.deepEqual(steps, [1]);
		} finally {
			mounted.unmount();
			page.remove();
		}
	});
});
