/** Native Side Question placement beside the exact transcript/composer anchor. */
import { computeMenuPlacement } from "./menu-shell";
import { clampDragged, fitFloatingHeight, FLOATING_WINDOW_EDGE as EDGE, FLOATING_WINDOW_MIN_HEIGHT as MIN_HEIGHT, FLOATING_WINDOW_WIDTH as WIDTH, type FloatingPlacement, type FloatingViewport } from "./floating-window-geometry";

type Rect = { left: number; right: number; top: number; bottom: number };
const GAP = 8;
const CAP_VH = 0.6;

export type SideThreadPlacement = FloatingPlacement;
export type SideThreadViewport = FloatingViewport;

/** A full-width panel cannot sit beside the native controls, so leave
 * enough vertical room to fit below them, even after a window shrink. */
function safeTop(width: number, viewport: SideThreadViewport): number {
	const corner = viewport.trafficLights ?? viewport.windowControls;
	return corner && width > viewport.width - corner.width - EDGE ? Math.max(EDGE, corner.height) : EDGE;
}

function clearTrafficLights(placement: SideThreadPlacement, contentHeight: number, viewport: SideThreadViewport): SideThreadPlacement {
	if (!viewport.trafficLights && !viewport.windowControls) return placement;
	const { style } = placement;
	const maxHeight = fitFloatingHeight(placement.maxHeight, style.width, viewport);
	const height = Math.min(Math.max(0, contentHeight), maxHeight);
	const top = style.top ?? viewport.height - (style.bottom ?? 0) - height;
	const at = clampDragged({ x: style.left, y: top }, { width: style.width, height }, viewport);
	if (at.x === style.left && at.y === top) return { style, maxHeight };
	return { style: { left: at.x, top: at.y, width: style.width }, maxHeight: Math.min(maxHeight, viewport.height - at.y - EDGE) };
}

export function placeSideThread({ kind, rect, viewport, contentHeight, dock }: {
	kind: "composer" | "dock" | "rect";
	rect: Rect;
	viewport: SideThreadViewport;
	contentHeight: number;
	/** The live lesson input, only relevant to transcript anchors. */
	dock?: Rect;
}): SideThreadPlacement {
	if (kind === "composer" || kind === "dock") {
		const cap = CAP_VH * viewport.height;
		const above = rect.top - GAP - EDGE;
		// An expanded dock can take nearly the whole session height. Overlap
		// it only as much as needed to leave usable room for the side editor.
		const minimum = Math.min(MIN_HEIGHT, cap, Math.max(0, viewport.height - 2 * EDGE));
		const maxHeight = Math.min(cap, kind === "dock" ? Math.max(above, minimum) : above);
		const bottom = viewport.height - rect.top + GAP;
		return clearTrafficLights({
			style: { left: rect.left, width: rect.right - rect.left, bottom: kind === "dock" ? Math.min(bottom, viewport.height - EDGE - maxHeight) : bottom },
			maxHeight,
		}, contentHeight, viewport);
	}
	const width = Math.max(0, Math.min(WIDTH, viewport.width - 2 * EDGE));
	const left = Math.max(EDGE, Math.min(rect.right - width, viewport.width - width - EDGE));
	// Let the shared popup logic choose the better side of the passage, but
	// give it only the space above the visible dock in this column. A tall
	// question must still leave a usable side editor. A scrolled-away anchor
	// must not push the panel offscreen.
	const coversDock = dock && dock.bottom > 0 && dock.bottom > dock.top && dock.right > dock.left
		&& left < dock.right && left + width > dock.left;
	const minimum = Math.min(MIN_HEIGHT, CAP_VH * viewport.height, Math.max(0, viewport.height - 2 * EDGE));
	const height = coversDock ? Math.min(viewport.height, Math.max(dock.top, minimum + safeTop(width, viewport) + GAP)) : viewport.height;
	const available = { ...viewport, height };
	const placed = computeMenuPlacement(rect, available, contentHeight, "down", "right");
	const down = placed.side === "down";
	const needed = Math.min(minimum, contentHeight > 0 ? contentHeight : minimum);
	const offset = Math.max(EDGE, Math.min(placed.style[down ? "top" : "bottom"] as number, height - EDGE - needed));
	const result = clearTrafficLights({
		style: { left, width, ...(down ? { top: offset } : { bottom: offset }) },
		maxHeight: Math.max(0, Math.min(CAP_VH * viewport.height, height - offset - EDGE)),
	}, contentHeight, available);
	// CSS bottom still refers to the full window.
	if (result.style.bottom !== undefined) result.style.bottom += viewport.height - height;
	return result;
}
