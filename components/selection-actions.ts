/**
 * WHEN AND WHERE A SELECTION TOOLBAR SHOWS (2026-10-31; semantics follow
 * T3 Code's selection actions, MIT). A pointer gesture reports after the
 * mouse is released — 500 ms later for a double click, to allow a third
 * click to expand the selection — and a frame after that, once layout has
 * settled. Keyboard selection reports on selectionchange. Escape, blur,
 * resize, a new press and scrolling dismiss; with restoreAfterScroll the
 * toolbar comes back once scrolling settles.
 */

export type SelectionActionPoint = { x: number; y: number };
export type RectLike = { left: number; top: number; right: number; bottom: number };
export type SelectionDismissReason = "interaction" | "cancel";

const EDGE = 8;
const MULTI_CLICK_SETTLE_MS = 500;
const SCROLL_SETTLE_MS = 150;

export function resolveSelectionActionPosition({ bounds, selectionRect, pointer, viewport }: {
	bounds: RectLike;
	selectionRect: RectLike | null;
	pointer: SelectionActionPoint | null;
	viewport: { width: number; height: number };
}): SelectionActionPoint {
	const preferred = pointer
		?? (selectionRect ? { x: selectionRect.right, y: selectionRect.bottom + 4 } : { x: bounds.right - 140, y: bounds.top + 12 });
	const minX = Math.max(bounds.left, 0) + EDGE;
	const maxX = Math.min(bounds.right, viewport.width) - EDGE;
	const minY = Math.max(bounds.top, 0) + EDGE;
	const maxY = Math.min(bounds.bottom, viewport.height) - EDGE;
	return {
		x: Math.min(Math.max(preferred.x, minX), Math.max(minX, maxX)),
		y: Math.min(Math.max(preferred.y, minY), Math.max(minY, maxY)),
	};
}

export function isSelectionRectVisible(rect: RectLike, clips: readonly RectLike[]): boolean {
	let { left, top, right, bottom } = rect;
	for (const clip of clips) {
		left = Math.max(left, clip.left);
		top = Math.max(top, clip.top);
		right = Math.min(right, clip.right);
		bottom = Math.min(bottom, clip.bottom);
	}
	return right > left && bottom > top;
}

export function observeSelectionActions({ element, getActionElement, restoreAfterScroll, onSelection, onDismiss }: {
	element: HTMLElement;
	getActionElement: () => HTMLElement | null;
	restoreAfterScroll: boolean;
	onSelection: (pointer: SelectionActionPoint | null) => void;
	onDismiss: (reason: SelectionDismissReason) => void;
}): { selectionChanged: () => void; cancel: () => void; dispose: () => void } {
	const view = element.ownerDocument.defaultView!;
	const document = element.ownerDocument;
	let press: PointerEvent | null = null;
	let clickCount = 0;
	let selectable = false;
	let shown = false;
	let restoring = false;
	let timer: number | undefined;
	let frame: number | undefined;

	const clearPending = () => {
		if (timer !== undefined) view.clearTimeout(timer);
		if (frame !== undefined) view.cancelAnimationFrame(frame);
		timer = frame = undefined;
		restoring = false;
	};
	const schedule = (delay: number, pointer: SelectionActionPoint | null, afterScroll = false) => {
		clearPending();
		restoring = afterScroll;
		timer = view.setTimeout(() => {
			timer = undefined;
			frame = view.requestAnimationFrame(() => {
				frame = undefined;
				restoring = false;
				shown = true;
				onSelection(pointer);
			});
		}, delay);
	};
	const active = () => shown || timer !== undefined || frame !== undefined;
	const dismiss = (reason: SelectionDismissReason) => {
		clearPending();
		shown = false;
		onDismiss(reason);
	};
	const onAction = (target: EventTarget | null) => {
		const action = getActionElement();
		return !!action && target instanceof view.Node && action.contains(target);
	};

	const pointerDownCapture = (event: PointerEvent) => {
		press = null;
		if (onAction(event.target)) { clearPending(); return; }
		if (active()) dismiss("interaction");
		press = event;
		clickCount = 0;
		const target = event.target;
		selectable = event.button === 0 && target instanceof view.Element && element.contains(target) &&
			!target.closest("button, summary, input, textarea, select, [role=button], [contenteditable=true]") &&
			view.getComputedStyle(target).userSelect !== "none";
	};
	// A drag handle can prevent the press during bubbling, suppressing all
	// compatibility mouse events. Use pointerup to release in that case too.
	// Mouse click counts are available on mousedown before pointerup.
	const mouseDown = (event: MouseEvent) => { if (press) clickCount = event.detail; };
	const release = (event: MouseEvent | PointerEvent) => {
		if (!press || ("pointerId" in event && event.pointerId !== press.pointerId)) return;
		const start = press;
		press = null;
		if (!selectable || start.defaultPrevented || event.button !== 0) return;
		schedule((clickCount || event.detail) === 2 ? MULTI_CLICK_SETTLE_MS : 0, { x: event.clientX, y: event.clientY });
	};
	// The toolbar owns Escape admission (the interaction controller has
	// captured its original owner before this listener). Don't dismiss here
	// before it can claim the same event.
	const keyDown = () => { press = null; };
	const cancel = () => { press = null; if (active()) dismiss("cancel"); };
	const contextMenu = () => { press = null; dismiss("interaction"); };
	const focusIn = (event: FocusEvent) => { if (active() && !onAction(event.target)) dismiss("interaction"); };
	const scroll = () => {
		if (press) return; // autoscroll while dragging keeps the gesture
		const wasShown = shown || restoring;
		if (active()) dismiss("cancel");
		if (!restoreAfterScroll || !wasShown) return;
		schedule(SCROLL_SETTLE_MS, null, true);
	};

	document.addEventListener("pointerdown", pointerDownCapture, true);
	document.addEventListener("mousedown", mouseDown, true);
	document.addEventListener("pointerup", release, true);
	document.addEventListener("mouseup", release, true);
	document.addEventListener("keydown", keyDown, true);
	document.addEventListener("focusin", focusIn, true);
	element.addEventListener("contextmenu", contextMenu);
	element.addEventListener("scroll", scroll, { capture: true, passive: true });
	view.addEventListener("pointercancel", cancel, true);
	view.addEventListener("blur", cancel);
	view.addEventListener("resize", cancel);

	return {
		selectionChanged() {
			if (press) { if (shown) dismiss("cancel"); return; }
			if (timer === undefined && frame === undefined) schedule(0, null);
		},
		cancel() { press = null; clearPending(); shown = false; },
		dispose() {
			press = null; clearPending();
			document.removeEventListener("pointerdown", pointerDownCapture, true);
			document.removeEventListener("mousedown", mouseDown, true);
			document.removeEventListener("pointerup", release, true);
			document.removeEventListener("mouseup", release, true);
			document.removeEventListener("keydown", keyDown, true);
			document.removeEventListener("focusin", focusIn, true);
			element.removeEventListener("contextmenu", contextMenu);
			element.removeEventListener("scroll", scroll, { capture: true });
			view.removeEventListener("pointercancel", cancel, true);
			view.removeEventListener("blur", cancel);
			view.removeEventListener("resize", cancel);
		},
	};
}
