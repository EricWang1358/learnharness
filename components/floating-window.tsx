"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { GripVertical, Pin, PinOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Hint } from "@/components/ui/hint";
import { HostCloseButton } from "./host-close-button";
import { fitFloatingFrame, resizeFloatingFrame, type FloatingFrame, type FloatingPlacement, type FloatingResizeEdge, type FloatingViewport } from "./floating-window-geometry";

function windowControlsOverlay(win: Window) {
	return (win.navigator as Navigator & { windowControlsOverlay?: EventTarget & { visible: boolean; getTitlebarAreaRect(): DOMRect } }).windowControlsOverlay;
}

export function floatingViewport(win: Window, avoidWindowControls: boolean): FloatingViewport {
	const viewport: FloatingViewport = { width: win.innerWidth, height: win.innerHeight };
	const root = win.document.documentElement;
	if (root.classList.contains("lh-electron") && root.dataset.lhPlatform === "darwin") {
		const css = win.getComputedStyle(root);
		const zoom = Number.parseFloat(css.getPropertyValue("--lh-zoom")) || 1;
		const width = Number.parseFloat(css.getPropertyValue("--lh-traffic-lights-width")) / zoom;
		const height = Number.parseFloat(css.getPropertyValue("--lh-traffic-lights-height")) / zoom;
		if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) viewport.trafficLights = { width, height };
	}
	if (avoidWindowControls && root.classList.contains("lh-electron")) {
		const overlay = windowControlsOverlay(win);
		const area = overlay?.visible ? overlay.getTitlebarAreaRect() : undefined;
		if (area && area.height > 0 && area.right < viewport.width) viewport.windowControls = { width: viewport.width - area.right, height: area.bottom };
	}
	return viewport;
}

const RESIZE_HANDLES: { edge: FloatingResizeEdge; className: string }[] = [
	{ edge: "n", className: "inset-x-3 top-0 h-2 cursor-ns-resize" },
	{ edge: "s", className: "inset-x-3 bottom-0 h-2 cursor-ns-resize" },
	{ edge: "w", className: "inset-y-3 left-0 w-2 cursor-ew-resize" },
	{ edge: "e", className: "inset-y-3 right-0 w-2 cursor-ew-resize" },
	{ edge: "nw", className: "left-0 top-0 size-3 cursor-nwse-resize" },
	{ edge: "ne", className: "right-0 top-0 size-3 cursor-nesw-resize" },
	{ edge: "sw", className: "bottom-0 left-0 size-3 cursor-nesw-resize" },
	{ edge: "se", className: "bottom-0 right-0 size-3 cursor-nwse-resize" },
];

type StartDrag = (event: ReactPointerEvent<HTMLElement>) => void;
type PlaceWindow = (box: HTMLElement, viewport: FloatingViewport) => FloatingPlacement;

/** A painted floating frame; placement and the lifetime of its contents are
 * supplied by its caller. The chrome never takes focus on drag or resize. */
export function FloatingWindow({ boxRef, title, place, observeAnchor, getAnchorRect, onPlaced, initialFrame, onFrameCommit, testId, resizeTestPrefix,
	zIndex, className, avoidWindowControls = false, docked = false, children }: {
	boxRef: RefObject<HTMLDivElement | null>;
	title: string;
	place: PlaceWindow;
	observeAnchor?: (box: HTMLElement) => { area?: Element | null; dock?: Element | null };
	getAnchorRect?: () => { left: number; top: number; right: number; bottom: number } | null;
	avoidWindowControls?: boolean;
	docked?: boolean;
	onPlaced?: () => void;
	initialFrame?: FloatingFrame;
	onFrameCommit?: (frame: FloatingFrame) => void;
	testId?: string;
	resizeTestPrefix?: string;
	zIndex: number;
	className?: string;
	children(startDrag: StartDrag): ReactNode;
}) {
	const [placement, setPlacement] = useState<FloatingPlacement | null>(null);
	const [frame, setFrame] = useState<FloatingFrame | null>(initialFrame ?? null);
	const frameRef = useRef(frame); frameRef.current = frame;
	const placementRef = useRef(placement); placementRef.current = placement;
	const lastAnchorRef = useRef<{ left: number; top: number; right: number; bottom: number } | null>(null);
	const anchorRectReader = useRef(getAnchorRect); anchorRectReader.current = getAnchorRect;
	const placedCallback = useRef(onPlaced); placedCallback.current = onPlaced;
	const interacting = useRef<(() => void) | undefined>(undefined);
	const travel = useRef({ x: 0, y: 0 });
	const followAnchor = !!observeAnchor && frame === null && !docked;
	const measurePlacement = useCallback((box: HTMLElement, viewport: FloatingViewport) => {
		const next = place(box, viewport);
		const { left, width, top, bottom, height } = next.style;
		setPlacement(previous => previous?.maxHeight === next.maxHeight && previous.style.left === left && previous.style.width === width
			&& previous.style.top === top && previous.style.bottom === bottom && previous.style.height === height ? previous : next);
	}, [place]);
	// A parent commit can move a visible anchor without any resize or scroll event.
	useLayoutEffect(() => {
		const box = boxRef.current, win = box?.ownerDocument.defaultView;
		if (interacting.current || !followAnchor || !box || !win) return;
		const read = anchorRectReader.current;
		if (!read) return;
		const next = read();
		const prev = lastAnchorRef.current;
		if (placementRef.current !== null && !next && !prev) return;
		if (placementRef.current !== null && next && prev
			&& next.left === prev.left && next.top === prev.top && next.right === prev.right && next.bottom === prev.bottom) return;
		lastAnchorRef.current = next ? { left: next.left, top: next.top, right: next.right, bottom: next.bottom } : null;
		measurePlacement(box, floatingViewport(win, avoidWindowControls));
	});
	useLayoutEffect(() => {
		const box = boxRef.current, win = box?.ownerDocument.defaultView;
		if (!interacting.current && followAnchor && box && win && !anchorRectReader.current) measurePlacement(box, floatingViewport(win, avoidWindowControls));
	}, [avoidWindowControls, boxRef, followAnchor, measurePlacement]);
	useLayoutEffect(() => {
		const box = boxRef.current;
		const win = box?.ownerDocument.defaultView;
		if (!box || !win || docked) return;
		let raf = 0;
		const fit = () => {
			raf = 0;
			if (interacting.current) return;
			const viewport = floatingViewport(win, avoidWindowControls);
			const frame = frameRef.current;
			if (frame) {
				const next = fitFloatingFrame(frame, viewport);
				if (next.x !== frame.x || next.y !== frame.y || next.width !== frame.width || next.height !== frame.height) setFrame(next);
			} else {
				const rect = anchorRectReader.current?.();
				if (rect !== undefined) lastAnchorRef.current = rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null;
				measurePlacement(box, viewport);
			}
		};
		const rePlace = () => { win.cancelAnimationFrame(raf); raf = win.requestAnimationFrame(fit); };
		if (!observeAnchor || frameRef.current) fit();
		const contentObserver = followAnchor && typeof ResizeObserver !== "undefined" ? new ResizeObserver(rePlace) : undefined;
		const observeContent = () => {
			if (!contentObserver) return;
			contentObserver.disconnect();
			contentObserver.observe(box);
			const surface = box.querySelector("[data-floating-surface]");
			if (surface) contentObserver.observe(surface);
			const inner = surface?.firstElementChild ?? box.firstElementChild;
			if (inner && inner !== surface) contentObserver.observe(inner);
			for (const scroller of Array.from(box.querySelectorAll("[data-side-scroll]"))) {
				contentObserver.observe(scroller);
				for (const child of Array.from(scroller.children)) contentObserver.observe(child);
			}
		};
		observeContent();
		const observer = followAnchor ? new MutationObserver((records) => {
			if (records.some((record) => record.type === "childList" && box.contains(record.target))) observeContent();
			rePlace();
		}) : undefined;
		observer?.observe(box, { childList: true, subtree: true });
		const chromeObserver = new MutationObserver(rePlace);
		chromeObserver.observe(box.ownerDocument.documentElement, { attributes: true, attributeFilter: ["style", "class", "data-lh-platform"] });
		const { area, dock } = (followAnchor && observeAnchor?.(box)) || {};
		const layoutObserver = followAnchor && typeof ResizeObserver !== "undefined" ? new ResizeObserver(rePlace) : undefined;
		if (area && area !== box) layoutObserver?.observe(area);
		if (dock) {
			layoutObserver?.observe(dock, { box: "border-box" });
			// The active dock variant can change without resizing its shell.
			observer?.observe(dock, { childList: true });
		}
		if (followAnchor) win.addEventListener("scroll", rePlace, { capture: true, passive: true });
		win.addEventListener("resize", rePlace);
		const overlay = avoidWindowControls ? windowControlsOverlay(win) : undefined;
		overlay?.addEventListener("geometrychange", rePlace);
		return () => {
			overlay?.removeEventListener("geometrychange", rePlace);
			win.cancelAnimationFrame(raf); observer?.disconnect(); contentObserver?.disconnect(); chromeObserver.disconnect(); layoutObserver?.disconnect();
			if (followAnchor) win.removeEventListener("scroll", rePlace, { capture: true });
			win.removeEventListener("resize", rePlace);
		};
	}, [avoidWindowControls, boxRef, docked, followAnchor, measurePlacement, observeAnchor]);
	const placed = !docked && (placement !== null || frame !== null);
	useEffect(() => { if (placed) placedCallback.current?.(); }, [placed]);

	useLayoutEffect(() => () => interacting.current?.(), [docked]);
	const start = (event: ReactPointerEvent<HTMLElement>, edge?: FloatingResizeEdge) => {
		const box = boxRef.current, win = box?.ownerDocument.defaultView;
		if (interacting.current || event.button !== 0 || !box || !win || (!edge && (event.target as Element).closest("button"))) return;
		event.preventDefault();
		const rect = box.getBoundingClientRect();
		const current = frameRef.current ?? { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
		const origin = { x: event.clientX, y: event.clientY };
		const handle = event.currentTarget, pointer = event.pointerId;
		handle.setPointerCapture(pointer);
		box.dataset.interacting = edge ? "resize" : "drag";
		let raf: number | undefined;
		let changed: FloatingFrame | undefined;
		const resolve = () => {
			const viewport = floatingViewport(win, avoidWindowControls);
			const delta = travel.current;
			return edge ? resizeFloatingFrame(current, edge, delta, viewport)
				: fitFloatingFrame({ ...current, x: current.x + delta.x, y: current.y + delta.y }, viewport);
		};
		const paint = () => {
			raf = undefined;
			changed = resolve();
			if (edge) setFrame(changed);
			else box.style.transform = `translate3d(${changed.x - current.x}px, ${changed.y - current.y}px, 0)`;
		};
		const move = (event: PointerEvent) => {
			if (event.pointerId !== pointer) return;
			travel.current.x = event.clientX - origin.x;
			travel.current.y = event.clientY - origin.y;
			raf ??= win.requestAnimationFrame(paint);
		};
		const end = (event: PointerEvent) => {
			if (event.pointerId !== pointer) return;
			// Release can precede the queued paint. Commit the newest sample.
			if (raf !== undefined) changed = resolve();
			cleanup();
			setFrame(changed ?? current);
			if (changed) onFrameCommit?.(changed);
		};
		const cleanup = () => {
			if (raf !== undefined) win.cancelAnimationFrame(raf);
			if (!edge) box.style.transform = "";
			delete box.dataset.interacting;
			handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", end);
			handle.removeEventListener("pointercancel", end); handle.removeEventListener("lostpointercapture", end);
			interacting.current = undefined;
		};
		interacting.current = cleanup;
		handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", end);
		handle.addEventListener("pointercancel", end); handle.addEventListener("lostpointercapture", end);
	};
	const style: React.CSSProperties = frame ? { left: frame.x, top: frame.y, width: frame.width, height: frame.height }
		: placement ? { ...placement.style, maxHeight: placement.maxHeight } : { left: 0, top: 0, visibility: "hidden" };
	return <div ref={boxRef} role={docked ? "region" : "dialog"} aria-label={title} data-testid={testId} tabIndex={-1}
		style={docked ? undefined : { position: "fixed", zIndex, ...style }} className={cn("lh-no-drag flex min-h-0 flex-col outline-none",
			docked ? "relative flex-1 overflow-hidden" : "overflow-visible [&[data-interacting]>[data-floating-surface]]:backdrop-filter-none", className)}>
		<div data-floating-surface=""
			className={docked ? "flex min-h-0 flex-1 flex-col overflow-hidden"
				: cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border bg-background/85 p-3 text-sm shadow-xl backdrop-blur-[8px]", placed && "lh-panel-enter")}>
			{children(start)}
		</div>
		{!docked && RESIZE_HANDLES.map(({ edge, className }) => <div key={edge} aria-hidden="true" data-floating-resize={edge}
			data-testid={resizeTestPrefix && (edge === "s" ? resizeTestPrefix : `${resizeTestPrefix}-${edge}`)} className={`absolute touch-none ${className}`}
			onPointerDown={event => start(event, edge)} />)}
	</div>;
}

export function FloatingPinButton({ onClick, unpin = false, preserveFocus = false, label, title, className, unavailable = false, ...props }: {
	onClick(): void; unpin?: boolean; preserveFocus?: boolean; label: string; title: string; className?: string; unavailable?: boolean;
	"data-right-panel-native-pin"?: "";
	"data-right-panel-unpin"?: "";
	"data-page-surface-corner-pin"?: "";
	"data-page-widget-pin"?: "";
}) {
	return <Hint label={title} side="bottom">
		<Button {...props} type="button" size="icon-xs" variant="ghost" className={cn(className, unavailable && "opacity-40")}
			aria-label={label} aria-disabled={unavailable || undefined}
			onPointerDown={preserveFocus ? event => { if (event.button === 0) event.preventDefault(); } : undefined}
			onClick={unavailable ? undefined : onClick}>
			{unpin ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
		</Button>
	</Hint>;
}

export function FloatingWindowHeader({ title, startDrag, icon, actions, close, closeLabel, testId }: {
	title: string; startDrag?: StartDrag; icon?: ReactNode; actions?: ReactNode; close(): void; closeLabel: string; testId?: string;
}) {
	return <div className={cn("flex shrink-0 items-center gap-1.5", startDrag && "cursor-grab touch-none select-none active:cursor-grabbing")}
		data-testid={testId} onPointerDown={startDrag}>
		{startDrag && <GripVertical aria-hidden="true" className="-ml-1 size-3.5 text-muted-foreground" />}
		{icon}
		<span className="min-w-0 flex-1 truncate font-ui text-xs text-muted-foreground">{title}</span>
		{actions}
		<Hint label={closeLabel} side="bottom"><HostCloseButton data-floating-window-close="" aria-label={closeLabel} onClick={close} /></Hint>
	</div>;
}
