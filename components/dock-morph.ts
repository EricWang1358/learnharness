/** Private WAAPI owner for DockOverlay. Plugin animations are independent. */
const DURATION = 120;
const EPSILON = 1;

// WAAPI timing options cannot resolve var() directly.
function timing(el: HTMLElement, duration: number) {
	const easing = el.ownerDocument?.defaultView?.getComputedStyle(el).getPropertyValue("--lh-ease-apple").trim();
	return { duration, easing: easing || "cubic-bezier(0.32, 0.72, 0, 1)" };
}

// Compensate for the default center origin so the bottom edge stays pinned.
function foldFrames(from: number, to: number) {
	return [
		{ transform: `translateY(${(to - from) / 2}px) scaleY(${from / to})` },
		{ transform: "translateY(0px) scaleY(1)" },
	];
}

/** Removing the preparation row can clamp the scroll offset before the
 * larger question spacer is measured in the same paint. Start at the last
 * visible position, ignoring stale offsets outside this movement. */
export function questionScrollOrigin(top: number, target: number, previous = top) {
	return previous > top && previous <= target ? previous : top;
}

export function reducedDockMotion() {
	return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Reserve once, move only painted pixels. A real scroll gesture owns the
 * view immediately. Never leave a transform on transcript links or editors. */
export function moveTranscript(column: HTMLElement, scroll: HTMLElement, delta: number) {
	if (Math.abs(delta) < EPSILON || reducedDockMotion() || !column.animate) return;
	const move = column.animate([
		{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" },
	], timing(column, 260));
	const cancel = () => {
		// On an intervening gesture, transfer the visible position to the
		// scroll offset before handing control to the reader.
		if (typeof DOMMatrixReadOnly !== "undefined" && move.playState === "running") {
			const transform = getComputedStyle(column).transform;
			if (transform && transform !== "none") scroll.scrollTop -= new DOMMatrixReadOnly(transform).m42;
		}
		move.cancel();
	};
	const events = ["wheel", "touchstart", "pointerdown", "keydown"];
	const release = () => { for (const event of events) scroll.removeEventListener(event, cancel); };
	for (const event of events) scroll.addEventListener(event, cancel, { passive: true });
	move.onfinish = move.oncancel = release;
	return () => { release(); move.cancel(); };
}

/** An important inline transform overrides WAAPI without cancelling it. Measuring
 * the actual shell preserves CSS max-height clamps, borders and all children.
 * Restore even when layout throws; no measurement style survives this call. */
export function naturalDockHeight(shell: HTMLElement) {
	const value = shell.style.getPropertyValue("transform");
	const priority = shell.style.getPropertyPriority("transform");
	try {
		shell.style.setProperty("transform", "none", "important");
		return shell.getBoundingClientRect().height;
	} finally {
		if (value) shell.style.setProperty("transform", value, priority);
		else shell.style.removeProperty("transform");
	}
}

export function createDockMorph() {
	let previous: { shell: HTMLElement; key: string; height: number; native: boolean } | null = null;
	let reveal: Animation | undefined;
	let owned: {
		shell: HTMLElement; key: string; animation: Animation; opening: boolean;
		target: number; duration: number;
	} | null = null;
	const live = (animation: Animation) => animation.playState !== "finished" && animation.playState !== "idle";
	const cancel = () => {
		reveal?.cancel();
		reveal = undefined;
		owned?.animation.cancel();
		owned = null;
	};
	return {
		/** Offer natural block geometry before starting a transition. Initial
		 * appearance is instant; same-key typing never animates. */
		layout(shell: HTMLElement, key: string, opening: boolean, onNaturalLayout: () => void, revealLayer?: HTMLElement | null) {
			if (previous?.shell === shell && previous.key === key) {
				if (owned && live(owned.animation)) return;
				previous.height = shell.getBoundingClientRect().height;
				onNaturalLayout();
				return;
			}
			cancel();
			const height = shell.getBoundingClientRect().height;
			onNaturalLayout();
			if (previous?.shell === shell && !reducedDockMotion() && revealLayer && (opening || previous.native)) {
				// Both native transitions use the final editor size immediately.
				// On submit, reveal the feedback without laying out a tall, empty
				// composer on every frame while its old height collapses.
				const offset = opening ? Math.min(180, Math.max(12, height - previous.height)) : -24;
				reveal = revealLayer.animate([
					{ opacity: 0, transform: `translateY(${offset}px)` },
					{ opacity: 1, transform: "translateY(0)" },
				], timing(revealLayer, 260));
			} else if (previous?.shell === shell && !reducedDockMotion() && height > 0 && Math.abs(previous.height - height) > EPSILON) {
				const animation = shell.animate(foldFrames(previous.height, height), timing(shell, DURATION));
				owned = { shell, key, animation, opening, target: height, duration: DURATION };
			}
			previous = { shell, key, height, native: opening && !!revealLayer };
		},
		/** Called after height constraints, including child-only ResizeObserver
		 * deliveries. Only an already-running opening may change its target. */
		retarget(key: string) {
			const active = owned;
			if (!active || active.key !== key || !active.opening || !live(active.animation)) return;
			const effect = active.animation.effect as KeyframeEffect | null;
			if (!effect) return;
			// Read the visible starting point BEFORE temporarily bypassing WAAPI.
			const visible = active.shell.getBoundingClientRect().height;
			// Keep the original DOCUMENT-TIMELINE completion, not wall time.
			// Pending starts can have null currentTime; no animation time has
			// elapsed yet. A suspended document timeline likewise consumes none.
			const currentTime = active.animation.currentTime;
			const remaining = active.duration - (typeof currentTime === "number" ? currentTime : 0);
			if (remaining <= 0) return;
			const target = naturalDockHeight(active.shell);
			if (target <= 0 || Math.abs(target - active.target) <= EPSILON || !live(active.animation)) return;
			// Reset BEFORE shortening duration: otherwise a late retarget could
			// transiently finish the effect at its old currentTime. All writes are
			// synchronous, with the captured visible height as the new first frame.
			active.animation.currentTime = 0;
			// The browser has already applied the new content height under
			// the old scale. Recover the pixels painted before this resize.
			effect.setKeyframes(foldFrames(visible / target * active.target, target));
			effect.updateTiming({ duration: remaining });
			active.duration = remaining;
			active.target = target;
			if (previous?.key === key) previous.height = target;
		},
		/** Layout-effect cleanup also runs for Activity hide. Reconnection starts
		 * from the preserved DOM without replaying a stale transition. */
		dispose() {
			cancel();
			previous = null;
		},
	};
}

/** Private horizontal FLIP owner for DockOverlay's bottom region (adaptive
 * question layout). Same duration/easing as the height morph, started in the
 * same layout pass after the height morph has measured its natural target.
 * Animates from the width last PAINTED: widths committed and replaced before
 * any paint (page load, a question's first measurement) never animate. */
export function createDockWidthMorph() {
	let painted: { el: HTMLElement; width: number; measured: number } | null = null;
	let pending: { el: HTMLElement; width: number; measured: number } | null = null;
	let frame = 0;
	let running: Animation | null = null;
	const live = () => !!running && running.playState !== "finished" && running.playState !== "idle";
	return {
		layout(el: HTMLElement, width: number, onFinish: () => void, instant = false) {
			const changed = pending?.el !== el || Math.abs(pending.width - width) > EPSILON;
			const skip = instant || reducedDockMotion();
			if (!changed && !skip) return;
			const interrupted = !skip && live() && pending?.el === el;
			const visible = interrupted ? el.getBoundingClientRect().width : 0;
			running?.cancel();
			running = null;
			const target = el.getBoundingClientRect().width;
			// Translate the interrupted scale back to the pre-layout width.
			const from = interrupted && pending && target > 0
				? pending.measured * visible / target
				: painted?.el === el ? painted.measured : NaN;
			pending = { el, width, measured: target };
			if (!frame && typeof requestAnimationFrame === "function") {
				frame = requestAnimationFrame(() => { frame = 0; painted = pending; });
			}
			if (skip || !Number.isFinite(from) || from <= 0 || target <= 0 || Math.abs(from - target) <= EPSILON) return;
			const animation = el.animate([{ transform: `scaleX(${from / target})` }, { transform: "scaleX(1)" }], timing(el, DURATION));
			running = animation;
			animation.finished.then(() => { if (running === animation) { running = null; onFinish(); } }, () => {});
		},
		/** A width morph is mid-flight: block heights are not settled. */
		animating: live,
		dispose() {
			running?.cancel();
			running = null;
			if (frame) cancelAnimationFrame(frame);
			frame = 0;
			painted = pending = null;
		},
	};
}
