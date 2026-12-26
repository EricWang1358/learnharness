"use client";

import {
	cloneElement, useCallback, useLayoutEffect, useRef, useState,
	type HTMLAttributes, type ReactElement, type ReactNode, type Ref, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { hideOthers } from "aria-hidden";
import { RemoveScroll } from "react-remove-scroll";
import { useBackdropDismiss } from "./backdrop-dismiss";
import {
	InteractionLayerOwner, isInteractionElementVisible, useInteractionLayer, useInteractionLayers,
	type CloseOutcome, type CloseReason, type LayerId, type OpeningLease,
} from "./interaction-layers";

/** Shared declarative paint ranks, never per-dialog foreground constants. */
export const INTERACTION_LAYER_Z_BASE = 100;

/** Exit transitions only run in live browsers with motion enabled (instant under
 * reduced-motion and non-browser unit-test DOMs). */
export function shouldAnimateExit(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function stripCloneSemantics(root: HTMLElement): void {
	root.setAttribute("data-closing", "");
	root.setAttribute("aria-hidden", "true");
	root.setAttribute("inert", "");
	root.style.pointerEvents = "none";
	for (const attr of ["id", "role", "aria-modal", "aria-label", "aria-labelledby", "aria-describedby", "data-testid", "tabindex", "name"]) {
		root.removeAttribute(attr);
	}
	for (const node of root.querySelectorAll("[id], [role], [aria-modal], [data-testid], [tabindex], [name]")) {
		node.removeAttribute("id");
		node.removeAttribute("role");
		node.removeAttribute("aria-modal");
		node.removeAttribute("data-testid");
		node.removeAttribute("tabindex");
		node.removeAttribute("name");
	}
}

const exitGhosts = new Map<string, () => void>();

export function clearExitGhost(ownerKey: string): void {
	exitGhosts.get(ownerKey)?.();
}

function appendExitGhost(host: HTMLElement, ghost: HTMLElement, lifetime: number, ownerKey?: string) {
	const win = host.ownerDocument.defaultView ?? window;
	const remove = () => {
		win.clearTimeout(timer);
		ghost.remove();
		if (ownerKey && exitGhosts.get(ownerKey) === remove) exitGhosts.delete(ownerKey);
	};
	if (ownerKey) {
		clearExitGhost(ownerKey);
		ghost.setAttribute("data-exit-owner", ownerKey);
		exitGhosts.set(ownerKey, remove);
	}
	host.appendChild(ghost);
	const timer = win.setTimeout(remove, lifetime);
}

type ScrollSnapshot = { top: number; left: number; descendants: Array<[number, number, number]> };

function captureScrolls(root: HTMLElement): ScrollSnapshot {
	const descendants: Array<[number, number, number]> = [];
	const nodes = root.querySelectorAll("*");
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i]!;
		if (node.scrollTop > 0 || node.scrollLeft > 0) descendants.push([i, node.scrollTop, node.scrollLeft]);
	}
	return { top: root.scrollTop, left: root.scrollLeft, descendants };
}

function restoreScrolls(root: HTMLElement, snap: ScrollSnapshot): void {
	if (snap.top > 0) root.scrollTop = snap.top;
	if (snap.left > 0) root.scrollLeft = snap.left;
	if (!snap.descendants.length) return;
	const nodes = root.querySelectorAll("*");
	for (const [index, top, left] of snap.descendants) {
		const target = nodes[index];
		if (!target) continue;
		if (top > 0) target.scrollTop = top;
		if (left > 0) target.scrollLeft = left;
	}
}

/** Play a GPU-only non-interactive exit clone on unmount so conditionally
 * rendered portals animate out while real focus/ARIA/layer cleanup stays frame-0. */
export function playExitGhost(el: HTMLElement | null, exitClass: string, durationMs: number, ownerKey?: string): void {
	if (!el || !shouldAnimateExit() || !el.isConnected || el.style.visibility === "hidden") return;
	if (el.querySelector("iframe, video, audio, object, embed")) return;
	const host = el.parentElement?.isConnected ? el.parentElement : el.ownerDocument.body;
	if (!host) return;
	const scrolls = captureScrolls(el);
	const clone = el.cloneNode(true) as HTMLElement;
	stripCloneSemantics(clone);
	// The placed popover selector otherwise outranks the exit animation.
	clone.removeAttribute("data-placed");
	clone.classList.remove("lh-menu-enter", "lh-backdrop-enter", "settings-dialog-pop", "lh-find-enter");
	clone.classList.add(exitClass);
	appendExitGhost(host, clone, durationMs + 30, ownerKey);
	restoreScrolls(clone, scrolls);
}

function playDialogExitGhost(backdrop: HTMLElement | null, zIndex: number, ownerKey: string): void {
	if (!backdrop || !shouldAnimateExit() || !backdrop.isConnected) return;
	if (backdrop.querySelector("iframe, video, audio, object, embed")) return;
	const scrolls = captureScrolls(backdrop);
	const doc = backdrop.ownerDocument;
	const wrapper = doc.createElement("div");
	wrapper.style.position = "fixed";
	wrapper.style.inset = "0";
	wrapper.style.zIndex = String(zIndex);
	wrapper.style.pointerEvents = "none";
	wrapper.style.isolation = "isolate";
	wrapper.setAttribute("data-closing", "");
	wrapper.setAttribute("aria-hidden", "true");
	wrapper.setAttribute("inert", "");
	const clone = backdrop.cloneNode(true) as HTMLElement;
	stripCloneSemantics(clone);
	clone.classList.remove("lh-backdrop-enter");
	clone.classList.add("lh-backdrop-exit");
	const frame = clone.firstElementChild;
	if (frame instanceof HTMLElement) {
		frame.classList.remove("settings-dialog-pop");
		frame.classList.add("lh-dialog-exit");
	}
	wrapper.appendChild(clone);
	appendExitGhost(doc.body, wrapper, 160, ownerKey);
	restoreScrolls(clone, scrolls);
}
type FrameProps = HTMLAttributes<HTMLElement> & { ref?: Ref<HTMLElement> };
export interface HostDialogProps {
	open: boolean;
	onClose: (reason: CloseReason) => CloseOutcome | void;
	layerId?: LayerId;
	ownerId?: LayerId | null;
	openingLease?: OpeningLease;
	initialFocusRef?: RefObject<HTMLElement | null>;
	/** Context to focus if the original opener is no longer eligible. */
	returnFocusFallback?: HTMLElement;
	headingRef?: RefObject<HTMLElement | null>;
	/** Existing visual root: classes, styles, ref and test IDs are retained. */
	frame?: ReactElement<FrameProps>;
	backdropProps?: HTMLAttributes<HTMLDivElement> & { "data-testid"?: string };
	"aria-label"?: string;
	"aria-labelledby"?: string;
	"aria-describedby"?: string;
	children: ReactNode;
}

/** Closed standalone/SSR renders are deliberately safe without a provider. */
export function HostDialog(props: HostDialogProps) {
	return props.open && (!props.openingLease || props.openingLease.owns()) ? <OpenHostDialog {...props} /> : null;
}

function assignRef(ref: Ref<HTMLElement> | undefined, node: HTMLElement | null) {
	if (typeof ref === "function") return ref(node);
	if (ref) ref.current = node;
}

function OpenHostDialog({
	onClose, layerId, ownerId, openingLease, initialFocusRef, headingRef, returnFocusFallback,
	frame = <div />, backdropProps = {}, children, ...labels
}: HostDialogProps) {
	const controller = useInteractionLayers();
	const boundaryRef = useRef<HTMLDivElement>(null);
	const backdropRef = useRef<HTMLDivElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const visualRef = useRef<HTMLElement | null>(null);
	const zIndexRef = useRef(INTERACTION_LAYER_Z_BASE);
	const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
	const openerRef = useRef<HTMLElement | null>(null);
	const focusedRef = useRef(false);
	const focusAuthorityRef = useRef({ active: false, order: 0 });
	const focusInitial = useCallback(() => {
		const root = boundaryRef.current;
		if (!root || controller.getActiveModal()?.rootRef.current !== root) return;
		const explicit = initialFocusRef?.current;
		if (controller.isElementEligible(explicit ?? null)) {
			explicit!.focus({ preventScroll: true });
			return;
		}
		const visual = visualRef.current ?? root;
		const fields = visual.querySelectorAll<HTMLElement>(
			"input:not([type]), input[type='text'], input[type='search'], input[type='email'], input[type='url'], input[type='tel'], input[type='password'], input[type='number'], textarea, [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']",
		);
		for (const field of fields) {
			if (field.matches("[readonly], [aria-readonly='true']") || !controller.isElementEligible(field)) continue;
			field.focus({ preventScroll: true });
			return;
		}
		const heading = headingRef?.current ?? visual.querySelector<HTMLElement>("h1,h2,h3,h4,h5,h6,[role='heading']");
		if (heading && isInteractionElementVisible(heading)) {
			if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
			heading.focus({ preventScroll: true });
		} else root.focus({ preventScroll: true });
	}, [controller, initialFocusRef, headingRef]);
	const layer = useInteractionLayer({
		id: layerId, kind: "modal", enabled: !!portalTarget,
		ownerId, rootRef: boundaryRef, portalRef: popupRef, onClose, focusInitial, openingLease,
	});
	const backdropGesture = useBackdropDismiss(() => {
		if (controller.isLayerEligible(layer.id)) controller.requestClose(layer.id, "backdrop");
	});

	useLayoutEffect(() => {
		const active = document.activeElement;
		openerRef.current = active instanceof HTMLElement ? active : null;
		setPortalTarget(document.body);
	}, []);

	useLayoutEffect(() => {
		if (!layer.active || !boundaryRef.current) return;
		return hideOthers(boundaryRef.current);
	}, [layer.active]);

	useLayoutEffect(() => {
		if (!layer.active || focusedRef.current) return;
		focusedRef.current = true;
		// Existing explicit autofocus remains an approved explicit focus choice.
		if (!boundaryRef.current?.contains(document.activeElement)) focusInitial();
	}, [layer.active, focusInitial]);

	useLayoutEffect(() => {
		focusAuthorityRef.current = { active: layer.active, order: layer.order };
		zIndexRef.current = INTERACTION_LAYER_Z_BASE + layer.order;
	});
	const [exitOwner] = useState(() => `dialog:${backdropProps["data-testid"] ?? labels["aria-label"] ?? layerId ?? "modal"}`);
	useLayoutEffect(() => {
		clearExitGhost(exitOwner);
		return () => playDialogExitGhost(backdropRef.current, zIndexRef.current, exitOwner);
	}, [exitOwner]);
	useLayoutEffect(() => () => {
		// The registration cleanup runs first. Deposed parents never acquire
		// return authority; a newer modal also revokes an old closing ticket.
		const authority = focusAuthorityRef.current;
		if (!authority.active || (controller.getActiveModal()?.order ?? 0) > authority.order) return;
		const generation = controller.getGeneration();
		const focusRevision = controller.getFocusRevision();
		const opener = openerRef.current;
		setTimeout(() => { controller.restoreFocus(opener, generation, focusRevision, openingLease, returnFocusFallback); }, 0);
	}, [controller, openingLease, returnFocusFallback]);

	const originalRef = frame.props.ref;
	const frameRef = useCallback((node: HTMLElement | null) => {
		visualRef.current = node;
		return assignRef(originalRef, node);
	}, [originalRef]);
	if (!portalTarget || (openingLease && !openingLease.owns())) return null;
	const visual = cloneElement(frame, {
		ref: frameRef,
		// The semantic boundary includes popup portals; the visual frame may
		// transform/clip freely without changing fixed viewport menu geometry.
		role: undefined,
		"aria-modal": undefined,
	}, children);
	const gestureKeys = Object.keys(backdropGesture) as (keyof typeof backdropGesture)[];
	const backdropClass = backdropProps.className ?? "";
	const composedBackdrop = {
		...backdropProps,
		className: /\blh-backdrop-enter\b/.test(backdropClass)
			? backdropClass
			: backdropClass ? `${backdropClass} lh-backdrop-enter` : "lh-backdrop-enter",
	};
	for (const key of gestureKeys) {
		const caller = backdropProps[key];
		const shared = backdropGesture[key];
		Object.assign(composedBackdrop, { [key]: (event: never) => { caller?.(event); shared(event); } });
	}
	return createPortal(
		<InteractionLayerOwner.Provider value={layer.id}>
			<RemoveScroll enabled={layer.active} forwardProps>
				<FocusScope asChild loop={false} trapped={layer.active}
					onMountAutoFocus={event => { event.preventDefault(); }}
					onUnmountAutoFocus={event => { event.preventDefault(); }}>
					<div ref={boundaryRef} role="dialog" tabIndex={-1}
						aria-modal={layer.active || undefined}
						aria-label={labels["aria-label"] ?? frame.props["aria-label"]}
						aria-labelledby={labels["aria-labelledby"] ?? frame.props["aria-labelledby"]}
						aria-describedby={labels["aria-describedby"] ?? frame.props["aria-describedby"]}
						aria-hidden={!layer.active || undefined} inert={!layer.active}
						data-interaction-layer={layer.id}
						style={{ position: "fixed", inset: 0, zIndex: INTERACTION_LAYER_Z_BASE + layer.order }}>
						{/* Local stacking contexts keep caller backdrop/frame z-index
						    classes from covering their owned popup host. Isolation does
						    not transform, clip or establish a fixed-position container. */}
						<div style={{ isolation: "isolate" }}><div ref={backdropRef} {...composedBackdrop}>{visual}</div></div>
						<div ref={popupRef} data-interaction-popup-host={layer.id} style={{ isolation: "isolate" }} />
					</div>
				</FocusScope>
			</RemoveScroll>
		</InteractionLayerOwner.Provider>,
		portalTarget,
	);
}
