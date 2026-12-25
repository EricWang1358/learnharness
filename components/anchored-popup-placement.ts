import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export type PopupSide = "up" | "down";
export type PopupAlign = "left" | "right";
type AnchorRect = { top: number; bottom: number; left: number; right: number };
export interface PopupPlacement {
	side: PopupSide;
	style: Record<string, string | number>;
	maxHeight: number;
}
interface Anchor {
	getAnchorRect?: () => AnchorRect | null;
	anchorRef?: RefObject<HTMLElement | null>;
	anchorTestid?: string;
}

const EDGE = 8;
const CAP_VH = 0.6;

export function popupAnchorRect({ getAnchorRect, anchorRef, anchorTestid }: Anchor, doc: Pick<Document, "querySelector">): AnchorRect | null {
	const virtual = getAnchorRect?.();
	if (virtual) return virtual;
	const element = anchorRef ? anchorRef.current : anchorTestid !== undefined ? doc.querySelector(`[data-testid="${anchorTestid}"]`) : null;
	return element?.getBoundingClientRect() ?? null;
}

/** Menus keep their original edge alignment and 96px minimum cap. Freeform
 * popovers clamp to the real room on both axes, including narrow windows. */
export function computePopupPlacement(rect: AnchorRect, viewport: { width: number; height: number }, contentHeight: number,
	preferredSide: PopupSide, align: PopupAlign, freeform?: { width: number; gap?: number }): PopupPlacement {
	const gap = freeform?.gap ?? 4;
	const edgeY = freeform ? Math.min(EDGE, viewport.height / 2) : EDGE;
	const clampY = (y: number) => freeform ? Math.max(edgeY, Math.min(viewport.height - edgeY, y)) : y;
	const top = clampY(rect.bottom + gap);
	const bottom = clampY(viewport.height - rect.top + gap);
	const availDown = viewport.height - edgeY - top;
	const availUp = viewport.height - edgeY - bottom;
	const preferredAvail = preferredSide === "down" ? availDown : availUp;
	const otherAvail = preferredSide === "down" ? availUp : availDown;
	const side = contentHeight > 0 && contentHeight > preferredAvail && otherAvail > preferredAvail
		? preferredSide === "down" ? "up" : "down" : preferredSide;
	const maxHeight = Math.max(freeform ? 0 : 96, Math.min(CAP_VH * viewport.height, side === "down" ? availDown : availUp));
	let horizontal: Record<string, number> = align === "right" ? { right: viewport.width - rect.right } : { left: rect.left };
	if (freeform) {
		const edge = Math.min(EDGE, viewport.width / 2);
		const maxWidth = viewport.width - 2 * edge;
		const width = Math.min(freeform.width, maxWidth);
		const left = align === "right" ? rect.right - width : rect.left;
		horizontal = { left: Math.max(edge, Math.min(viewport.width - edge - width, left)), maxWidth };
	}
	const vertical: Record<string, number> = side === "down" ? { top } : { bottom };
	return { side, style: { ...horizontal, ...vertical }, maxHeight };
}

/** One hidden measuring pass, then viewport-relative reanchoring. Only freeform
 * observes content size changes; legacy menu sites keep their event policy. */
export function useAnchoredPlacement({ root, content, anchorRef, anchorTestid, getAnchorRect, preferredSide, align, gap, portal, trackAnchor, suspended }: Anchor & {
	root: RefObject<HTMLDivElement | null>;
	content?: RefObject<HTMLElement | null>;
	preferredSide: PopupSide;
	align: PopupAlign;
	gap?: number;
	portal?: HTMLElement | null;
	/** Tracked popover anchors can move without any resize or scroll. */
	trackAnchor?: () => boolean;
	suspended?: boolean;
}) {
	const [placed, setPlaced] = useState<PopupPlacement | null>(null);
	const committedPlacement = useRef<PopupPlacement | null>(null);
	const rectReader = useRef(getAnchorRect);
	const admitProbe = useRef(trackAnchor);
	rectReader.current = getAnchorRect;
	admitProbe.current = trackAnchor;
	const tracking = !!trackAnchor;
	useLayoutEffect(() => {
		if (portal === null || suspended) return;
		const doc = root.current?.ownerDocument ?? document;
		const win = doc.defaultView ?? window;
		let raf: number | undefined;
		let stopped = false;
		let dirty = false;
		let previous: { rect: AnchorRect; width: number; height: number } | undefined;
		const place = (force: boolean) => {
			if (tracking && !admitProbe.current?.()) { previous = undefined; return; }
			const rect = popupAnchorRect({ getAnchorRect: rectReader.current, anchorRef, anchorTestid }, doc);
			const element = root.current;
			if (!rect || !element) return;
			const { innerWidth: width, innerHeight: height } = win;
			if (!force && previous && previous.width === width && previous.height === height &&
				previous.rect.top === rect.top && previous.rect.bottom === rect.bottom && previous.rect.left === rect.left && previous.rect.right === rect.right) return;
			previous = { rect, width, height };
			const p = computePopupPlacement(rect, { width, height }, element.scrollHeight,
				preferredSide, align, content && { width: element.getBoundingClientRect().width, gap });
			const old = committedPlacement.current;
			if (old && old.side === p.side && old.maxHeight === p.maxHeight &&
				Object.keys(p.style).every(key => p.style[key] === old.style[key])) return;
			committedPlacement.current = p;
			setPlaced(p);
		};
		// Position-only transitions need samples between layout notifications.
		// Track concurrent properties separately and bound missing end events.
		const moving = new Map<Element, Set<string>>();
		let deadline = 0;
		const tick = (now: number) => {
			raf = undefined;
			if (stopped) return;
			const force = dirty;
			dirty = false;
			place(force);
			if (now >= deadline) moving.clear();
			if (moving.size) schedule();
		};
		const schedule = () => {
			if (!stopped && raf === undefined) raf = requestAnimationFrame(tick);
		};
		const rePlace = () => { dirty = true; schedule(); };
		place(true);
		const observer = (content || tracking) && typeof ResizeObserver !== "undefined" ? new ResizeObserver(rePlace) : undefined;
		if (content?.current) observer?.observe(content.current);
		const anchor = anchorRef?.current;
		const flow = anchor?.closest("[data-top-bar-flow], [data-page-main-body], [data-right-panel]");
		const frame = anchor?.closest("[data-page-frame]");
		for (const node of [anchor, flow, anchor?.closest("header")]) if (node) observer?.observe(node);
		const mutations = tracking && typeof MutationObserver !== "undefined" ? new MutationObserver(rePlace) : undefined;
		const transition = (event: TransitionEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			if (event.type === "transitionend" || event.type === "transitioncancel") {
				const properties = moving.get(target);
				if (!properties?.delete(event.propertyName)) return;
				if (!properties.size) moving.delete(target);
			} else {
				if (!(anchor && target.contains(anchor)) && !target.matches("aside, [data-right-panel], .sidebar-motion")) return;
				deadline = Math.max(deadline, performance.now() + 450);
				const properties = moving.get(target) ?? new Set<string>();
				properties.add(event.propertyName);
				moving.set(target, properties);
			}
			schedule();
		};
		const events = ["transitionrun", "transitionstart", "transitionend", "transitioncancel"] as const;
		if (tracking) {
			for (const node of [frame, doc.querySelector("aside"), doc.querySelector("[data-right-panel]")]) if (node) observer?.observe(node);
			// Observe the anchor path, not the changing transcript subtree.
			for (let node = anchor; node; node = node.parentElement) {
				mutations?.observe(node, { attributes: true, attributeFilter: ["style", "class", "data-state", "aria-expanded", "hidden", "inert", "aria-hidden"] });
			}
			for (const type of events) doc.addEventListener(type, transition, true);
		}
		win.addEventListener("scroll", rePlace, { capture: true, passive: true });
		win.addEventListener("resize", rePlace, { passive: true });
		return () => {
			stopped = true;
			observer?.disconnect();
			mutations?.disconnect();
			if (raf !== undefined) cancelAnimationFrame(raf);
			if (tracking) for (const type of events) doc.removeEventListener(type, transition, true);
			win.removeEventListener("scroll", rePlace, { capture: true });
			win.removeEventListener("resize", rePlace);
		};
	}, [anchorRef, anchorTestid, preferredSide, align, root, content, gap, portal, tracking, suspended]);
	return placed;
}
