import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { isSelectionRectVisible, observeSelectionActions, resolveSelectionActionPosition, type SelectionActionPoint } from "../components/selection-actions.ts";

const bounds = { left: 100, top: 50, right: 700, bottom: 650 };
const viewport = { width: 1000, height: 800 };

describe("resolveSelectionActionPosition", () => {
	it("prefers the pointer", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: { left: 200, top: 100, right: 300, bottom: 120 }, pointer: { x: 250, y: 110 }, viewport }), { x: 250, y: 110 });
	});
	it("falls back to the right end of the last line, 4px below", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: { left: 200, top: 100, right: 300, bottom: 120 }, pointer: null, viewport }), { x: 300, y: 124 });
	});
	it("falls back to the top right of the bounds without a rect", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: null, pointer: null, viewport }), { x: 560, y: 62 });
	});
	it("clamps 8px inside the bounds and the window", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: null, pointer: { x: 5, y: 900 }, viewport }), { x: 108, y: 642 });
	});
});

describe("isSelectionRectVisible", () => {
	it("needs a positive-area intersection with every clip", () => {
		const rect = { left: 10, top: 10, right: 50, bottom: 20 };
		assert.equal(isSelectionRectVisible(rect, [{ left: 0, top: 0, right: 100, bottom: 100 }]), true);
		assert.equal(isSelectionRectVisible(rect, [{ left: 50, top: 0, right: 100, bottom: 100 }]), false);
		assert.equal(isSelectionRectVisible(rect, [{ left: 0, top: 0, right: 100, bottom: 100 }, { left: 0, top: 20, right: 100, bottom: 30 }]), false);
	});
});

/** Fire real DOM events, but step the debounce timer and paint separately.
 * This lets a scroll land between the timeout and its animation frame. */
function selectionEvents(restoreAfterScroll = true) {
	const dom = parseHTML('<html><body><main><p>text</p><summary><span></span></summary><div></div></main></body></html>');
	const { document, Event, Element, Node, EventTarget } = dom;
	const element = document.querySelector("main")!;
	const calls: (SelectionActionPoint | null)[] = [];
	const queue = new Map<number, { delay: number | "frame"; run: () => void }>();
	let id = 0;
	const enqueue = (run: () => void, delay: number | "frame") => {
		queue.set(++id, { run, delay });
		return id;
	};
	const view = Object.assign(new EventTarget(), {
		Element, Node,
		getComputedStyle: (e: HTMLElement) => ({ userSelect: e.localName === "div" ? "none" : "auto" }),
		setTimeout: enqueue, clearTimeout: (key: number) => queue.delete(key),
		requestAnimationFrame: (run: () => void) => enqueue(run, "frame"),
		cancelAnimationFrame: (key: number) => queue.delete(key),
	});
	Object.defineProperty(document, "defaultView", { value: view });
	const observer = observeSelectionActions({ element, restoreAfterScroll, getActionElement: () => null,
		onDismiss: () => {}, onSelection: (point) => calls.push(point) });
	function send(type: string, selector = "p", detail = 1) {
		const target = selector === "window" ? view : element.querySelector(selector)!;
		target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
			button: 0, pointerId: 16, clientX: 80, clientY: 25, detail,
		}));
	}
	function tick(delay: number | "frame") {
		assert.equal(queue.size, 1);
		const [key, step] = [...queue][0]!;
		assert.equal(step.delay, delay);
		queue.delete(key);
		step.run();
	}
	return { element, calls, queue, send, tick, ...observer };
}

describe("selection action gestures", () => {
	it("releases a drag even when preventDefault suppressed the compatibility mouse events", () => {
		const f = selectionEvents();
		f.element.querySelector("p")!.addEventListener("pointerdown", event => event.preventDefault());
		f.send("pointerdown");
		f.selectionChanged();
		f.send("pointerup");
		assert.equal(f.queue.size, 0);
		f.selectionChanged();
		f.tick(0); f.tick("frame");
		assert.deepEqual(f.calls, [null]);
		f.dispose();
	});

	it("does not revive selections on summary descendants or nonselectable areas", () => {
		const f = selectionEvents();
		for (const target of ["span", "div"]) {
			f.send("pointerdown", target);
			f.send("pointerup", target);
			f.send("mouseup", target);
			assert.equal(f.queue.size, 0);
		}
		f.dispose();
	});

	it("delays double clicks, lets the third click settle immediately and reports each only once", () => {
		const f = selectionEvents();
		for (const detail of [2, 3]) {
			f.send("pointerdown");
			f.send("mousedown", "p", detail);
			f.send("pointerup", "p", 0);
			f.send("mouseup", "p", detail);
			f.tick(detail === 2 ? 500 : 0); f.tick("frame");
		}
		assert.deepEqual(f.calls, [{ x: 80, y: 25 }, { x: 80, y: 25 }]);
		f.dispose();
	});

	it("keeps scroll recovery pending until paint and honors dismissal, cancellation and disposal", () => {
		const f = selectionEvents();
		for (const type of ["blur", "pointercancel"]) {
			f.send("pointerdown"); f.send(type, "window");
			f.selectionChanged(); f.tick(0); f.tick("frame");
			f.send("scroll"); f.tick(150);
			f.send("scroll"); f.tick(150); f.tick("frame");
			f.send("scroll"); f.tick(150); f.cancel();
			assert.equal(f.queue.size, 0);
		}
		assert.deepEqual(f.calls, [null, null, null, null]);
		f.selectionChanged(); f.tick(0); f.dispose();
		f.send("pointerdown"); f.send("pointerup");
		assert.equal(f.queue.size, 0);
	});
});
