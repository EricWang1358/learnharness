"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { PROSE_FONT_MAX, PROSE_FONT_MIN } from "@/src/core";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { useAppearance } from "./settings/appearance";

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const PIXELS_PER_STEP = 100;
const LINES_PER_STEP = 3;
const IDLE_RESET_MS = 400;
const ANCHOR_STALE_MS = 500;
const BOTTOM_TOLERANCE_PX = 2;
const STEP_EPS = 1e-6;
const MAX_DESCEND_DEPTH = 6;

/** Inline diagrams, previews, overlays, dialogs, menus, and non-prose chrome
 *  excluded even when mounted inside a session conversation container. */
const ZOOM_EXCLUDED_SELECTOR = [
	"[data-zoom-exclude]",
	'[data-testid="plan-marginalia"]',
	'[data-testid="plan-block-full"]',
	'[data-testid="md-mermaid"]',
	'[data-streamdown="mermaid"]',
	'[data-testid="demo-card"]',
	'[data-testid="image-card"]',
	'[data-testid="visual-card"]',
	'[data-testid="mermaid-overlay"]',
	'[data-testid="plan-popup"]',
	'[data-testid="stats-bar"]',
	'[data-testid="side-thread"]',
	'[data-testid="citation-comment-popover"]',
	'[data-testid="chain-table-overlay"]',
	'[data-testid="cheat-sheet"]',
	"[data-lh-menu]",
	"[data-radix-popper-content-wrapper]",
	'[role="dialog"]',
	'[role="menu"]',
	'[role="listbox"]',
	"iframe",
	"canvas",
].join(", ");

const ANCHOR_BLOCK_SELECTOR =
	"p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, tr, [data-transcript-row]";

export interface SessionZoomScrollContext {
	scrollRef: RefObject<HTMLElement | null>;
	state: {
		isAtBottom: boolean;
		escapedFromLock: boolean;
		scrollTop: number;
		readonly calculatedTargetScrollTop: number;
	};
}

export type SessionReadingAnchor =
	| { mode: "bottom" }
	| { mode: "element"; element: Element; offset: number; scrollRatio: number };

export function isZoomWheelEvent(
	event: Pick<WheelEvent, "ctrlKey" | "altKey" | "metaKey" | "deltaX" | "deltaY">,
): boolean {
	if (!event.ctrlKey || event.altKey || event.metaKey) return false;
	if (event.deltaY === 0) return false;
	return Math.abs(event.deltaY) >= Math.abs(event.deltaX);
}

/** Accumulate fractional trackpad wheel deltas into discrete 1px steps. */
export function createZoomStepAccumulator() {
	let pending = 0;
	let lastAt = -Infinity;
	return {
		push(event: Pick<WheelEvent, "deltaMode" | "deltaY">, now = Date.now()): number {
			// Positive steps = zoom in (wheel up, negative deltaY).
			const delta = event.deltaMode === 1
				? -event.deltaY / LINES_PER_STEP
				: event.deltaMode === 2
					? -event.deltaY
					: -event.deltaY / PIXELS_PER_STEP;
			if (delta === 0) return 0;
			if (
				now - lastAt > IDLE_RESET_MS ||
				(pending !== 0 && Math.sign(delta) !== Math.sign(pending))
			) {
				pending = 0;
			}
			lastAt = now;
			pending += delta;
			const magnitude = Math.abs(pending);
			if (magnitude + STEP_EPS < 1) return 0;
			const steps = Math.sign(pending) * Math.floor(magnitude + STEP_EPS);
			pending -= steps;
			if (Math.abs(pending) < STEP_EPS) pending = 0;
			return steps;
		},
		reset() {
			pending = 0;
			lastAt = -Infinity;
		},
	};
}

function elementFromEventTarget(target: EventTarget | null): Element | null {
	if (!target || typeof target !== "object") return null;
	if ("closest" in target && typeof target.closest === "function") return target as Element;
	if ("parentElement" in target) {
		return (target as { parentElement?: Element | null }).parentElement ?? null;
	}
	return null;
}

export function isZoomTargetAllowed(
	target: EventTarget | null,
	root: HTMLElement,
	allowTarget?: (el: Element) => boolean,
): boolean {
	const el = elementFromEventTarget(target);
	if (!el || !root.contains(el)) return false;
	const excluded = el.closest(ZOOM_EXCLUDED_SELECTOR);
	if (excluded && root.contains(excluded)) return false;
	return allowTarget ? allowTarget(el) : true;
}

function isRectVisibleInViewport(rect: DOMRect, viewportRect: DOMRect): boolean {
	return rect.height > 0 && rect.bottom > viewportRect.top + 1 && rect.top < viewportRect.bottom;
}

/** O(log n) search for the first vertically stacked child intersecting viewport top. */
function firstVisibleChild(container: Element, vpRect: DOMRect): Element | null {
	const children = container.children;
	const count = children.length;
	if (count === 0) return null;
	let lo = 0;
	let hi = count - 1;
	let match = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const child = children[mid];
		if (!child) break;
		const rect = child.getBoundingClientRect();
		if (rect.bottom > vpRect.top + 1) {
			match = mid;
			hi = mid - 1;
		} else {
			lo = mid + 1;
		}
	}
	if (match < 0) return null;
	const candidate = children[match];
	if (!candidate) return null;
	return isRectVisibleInViewport(candidate.getBoundingClientRect(), vpRect) ? candidate : null;
}

function anchorFromHit(el: Element, column: HTMLElement, vpRect: DOMRect): Element | null {
	if (!column.contains(el)) return null;
	const block = el.closest(ANCHOR_BLOCK_SELECTOR);
	if (!block || !column.contains(block)) return null;
	return isRectVisibleInViewport(block.getBoundingClientRect(), vpRect) ? block : null;
}

function pickAnchorElement(
	viewport: HTMLElement,
	column: HTMLElement | null,
	target: EventTarget | null,
): Element | null {
	if (!column) return null;
	const vpRect = viewport.getBoundingClientRect();
	const targetEl = elementFromEventTarget(target);
	if (targetEl) {
		const direct = anchorFromHit(targetEl, column, vpRect);
		if (direct) return direct;
	}

	// Prefer O(1) browser hit-testing inside the viewport before falling back.
	const doc = viewport.ownerDocument;
	if (vpRect.width > 0 && vpRect.height > 0) {
		const x = vpRect.left + vpRect.width / 2;
		const probes = [
			vpRect.top + Math.min(16, vpRect.height / 2),
			vpRect.top + vpRect.height / 3,
		];
		for (const y of probes) {
			const hits = typeof doc.elementsFromPoint === "function"
				? doc.elementsFromPoint(x, y)
				: typeof doc.elementFromPoint === "function"
					? [doc.elementFromPoint(x, y)].filter((el): el is Element => el !== null)
					: [];
			for (const hit of hits) {
				const found = anchorFromHit(hit, column, vpRect);
				if (found) return found;
			}
		}
	}

	// Bounded O(log n) vertical descent for synthetic DOMs or inter-block gaps.
	let current = firstVisibleChild(column, vpRect);
	if (!current) return null;
	let anchor: Element = current;
	for (let depth = 0; depth < MAX_DESCEND_DEPTH && current.children.length > 0; depth++) {
		const nested = firstVisibleChild(current, vpRect);
		if (!nested) break;
		current = nested;
		if (current.matches(ANCHOR_BLOCK_SELECTOR)) {
			anchor = current;
			if (!current.hasAttribute("data-transcript-row")) break;
		}
	}
	return anchor;
}

export function captureReadingAnchor(
	scrollContext: SessionZoomScrollContext,
	column: HTMLElement | null,
	target: EventTarget | null,
): SessionReadingAnchor | null {
	const viewport = scrollContext.scrollRef.current;
	if (!viewport) return null;
	const maxScroll = Math.max(viewport.scrollHeight - viewport.clientHeight, 0);
	const physicalDistance = maxScroll - viewport.scrollTop;
	const { isAtBottom, escapedFromLock } = scrollContext.state;
	if ((isAtBottom && !escapedFromLock) || physicalDistance <= BOTTOM_TOLERANCE_PX) {
		return { mode: "bottom" };
	}
	const element = pickAnchorElement(viewport, column, target);
	if (!element) return null;
	const scrollRatio = maxScroll > 0 ? Math.min(Math.max(viewport.scrollTop / maxScroll, 0), 1) : 0;
	const vpTop = viewport.getBoundingClientRect().top;
	return {
		mode: "element",
		element,
		offset: element.getBoundingClientRect().top - vpTop,
		scrollRatio,
	};
}

export function restoreReadingAnchor(
	scrollContext: SessionZoomScrollContext,
	anchor: SessionReadingAnchor,
): void {
	const viewport = scrollContext.scrollRef.current;
	if (!viewport) return;
	if (anchor.mode === "bottom") {
		scrollContext.state.scrollTop = scrollContext.state.calculatedTargetScrollTop;
		return;
	}
	const maxScroll = Math.max(viewport.scrollHeight - viewport.clientHeight, 0);
	if (anchor.element.isConnected) {
		const nextOffset =
			anchor.element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
		const delta = nextOffset - anchor.offset;
		if (delta !== 0) {
			scrollContext.state.scrollTop = Math.min(
				Math.max(viewport.scrollTop + delta, 0),
				maxScroll,
			);
		}
		return;
	}
	scrollContext.state.scrollTop = Math.min(Math.max(anchor.scrollRatio * maxScroll, 0), maxScroll);
}

export interface UseSessionTextZoomOptions {
	rootRef: RefObject<HTMLElement | null>;
	allowTarget?: (el: Element) => boolean;
	scrollContext?: SessionZoomScrollContext | null;
	columnRef?: RefObject<HTMLElement | null>;
	zoomAtRef?: RefObject<number>;
	/** Rebind token when a wrapper ref resolves after mount (e.g. StickToBottom). */
	bindKey?: unknown;
	/** Optional overrides for isolated unit tests; production uses useAppearance(). */
	adjustFontSize?: (steps: number) => void;
	fontSize?: number;
}

export function useSessionTextZoom({
	rootRef,
	allowTarget,
	scrollContext = null,
	columnRef,
	zoomAtRef,
	bindKey,
	adjustFontSize,
	fontSize,
}: UseSessionTextZoomOptions): void {
	const { appearance, adjustProseFontSize } = useAppearance();
	const controller = useOptionalInteractionLayers();

	const effectiveSize = fontSize ?? appearance.proseFontSize;
	const latestRef = useRef({
		size: effectiveSize,
		adjust: adjustFontSize ?? adjustProseFontSize,
		allowTarget,
		scrollContext,
		columnRef,
		controller,
		zoomAtRef,
	});
	latestRef.current = {
		size: effectiveSize,
		adjust: adjustFontSize ?? adjustProseFontSize,
		allowTarget,
		scrollContext,
		columnRef,
		controller,
		zoomAtRef,
	};

	const pendingAnchorRef = useRef<{ anchor: SessionReadingAnchor; at: number } | null>(null);
	const accumulatorRef = useRef<ReturnType<typeof createZoomStepAccumulator> | null>(null);
	if (!accumulatorRef.current) accumulatorRef.current = createZoomStepAccumulator();

	const prevSizeRef = useRef(effectiveSize);
	useIsoLayoutEffect(() => {
		if (prevSizeRef.current === effectiveSize) return;
		prevSizeRef.current = effectiveSize;
		const pending = pendingAnchorRef.current;
		pendingAnchorRef.current = null;
		const ctx = latestRef.current.scrollContext;
		if (pending && ctx) restoreReadingAnchor(ctx, pending.anchor);
	}, [effectiveSize]);

	useIsoLayoutEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		const accumulator = accumulatorRef.current!;

		const onWheel = (event: WheelEvent) => {
			if (!isZoomWheelEvent(event)) return;
			const latest = latestRef.current;
			if (!isZoomTargetAllowed(event.target, root, latest.allowTarget)) return;
			if (!isInteractionScopeEligible(root, latest.controller)) return;

			// Intercept in capture phase before stick-to-bottom, dock forwarding,
			// and browser page zoom — including at the 12px / 48px boundaries.
			event.preventDefault();
			event.stopPropagation();

			const now = Date.now();
			const steps = accumulator.push(event, now);
			if (steps === 0) return;

			if ((steps < 0 && latest.size <= PROSE_FONT_MIN) || (steps > 0 && latest.size >= PROSE_FONT_MAX)) {
				accumulator.reset();
				return;
			}

			if (latest.scrollContext) {
				const stale = !pendingAnchorRef.current || now - pendingAnchorRef.current.at > ANCHOR_STALE_MS;
				if (stale) {
					const anchor = captureReadingAnchor(
						latest.scrollContext,
						latest.columnRef?.current ?? null,
						event.target,
					);
					if (anchor) pendingAnchorRef.current = { anchor, at: now };
				}
			}

			if (latest.zoomAtRef) latest.zoomAtRef.current = now;
			latest.adjust(steps);
		};

		root.addEventListener("wheel", onWheel, { capture: true, passive: false });
		return () => {
			root.removeEventListener("wheel", onWheel, { capture: true });
			accumulator.reset();
			pendingAnchorRef.current = null;
		};
	}, [rootRef, bindKey]);
}
