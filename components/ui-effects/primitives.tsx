"use client";

import {
	forwardRef,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
	type ButtonHTMLAttributes,
	type CSSProperties,
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	type RefObject,
} from "react";
import {
	AnimatePresence,
	motion,
	useMotionTemplate,
	useMotionValue,
	useSpring,
	useTransform,
	type MotionStyle,
	type MotionValue,
} from "motion/react";
import { Check, RotateCcw } from "lucide-react";
import { useUiLanguage, useUiText } from "@/components/ui-language";
import { useUiEffect, useUiEffectIntensity } from "./hooks.ts";

const APPLE_EASE = [0.32, 0.72, 0, 1] as const;

function subscribeReducedMotion(onChange: () => void): () => void {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
	const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
	if (!mq) return () => {};
	if (typeof mq.addEventListener === "function") {
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener?.("change", onChange);
	}
	if (typeof mq.addListener === "function") {
		mq.addListener(onChange);
		return () => mq.removeListener?.(onChange);
	}
	return () => {};
}

function getReducedMotionSnapshot(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
}

/** SSR-safe reduced-motion hook: always returns false on SSR & initial hydration
 *  pass so server and client DOM stay structurally identical, then syncs to the
 *  live media query immediately after mount (CSS already suppresses motion on
 *  first paint). */
export function useClientReducedMotion(): boolean {
	return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false);
}

function clamp(v: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, v));
}

function useContainerScrollProgress(
	active: boolean,
	containerRef?: RefObject<HTMLElement | null>,
	controlledProgress?: number,
	container?: HTMLElement | null,
) {
	const rawProgress = useMotionValue(
		active && typeof controlledProgress === "number" ? clamp(controlledProgress, 0, 1) : 0,
	);
	const progress = useSpring(rawProgress, { stiffness: 260, damping: 32, restDelta: 0.001 });

	useEffect(() => {
		if (!active) {
			rawProgress.set(0);
			return;
		}
		if (typeof controlledProgress === "number") {
			rawProgress.set(clamp(controlledProgress, 0, 1));
			return;
		}
		const el = container ?? containerRef?.current;
		if (!el) {
			rawProgress.set(0);
			return;
		}
		let last = -1;
		let rafId: number | null = null;
		const measure = () => {
			rafId = null;
			const max = el.scrollHeight - el.clientHeight;
			const next = max <= 4 ? 0 : clamp(el.scrollTop / max, 0, 1);
			if (Math.abs(next - last) < 0.002) return;
			last = next;
			rawProgress.set(next);
		};
		const schedule = () => {
			if (rafId !== null) return;
			rafId = requestAnimationFrame(measure);
		};
		measure();
		el.addEventListener("scroll", schedule, { passive: true });
		window.addEventListener("resize", schedule, { passive: true });
		const ro = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
		if (ro) {
			ro.observe(el);
		}
		return () => {
			if (rafId !== null) cancelAnimationFrame(rafId);
			el.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
			ro?.disconnect();
		};
	}, [active, container, containerRef, controlledProgress, rawProgress]);

	return progress;
}

/* ===== Pointer Helper: Glowing Edge (ac-glow-card) ===== */
const glowRafMap = new WeakMap<HTMLElement, number>();
export function trackGlowPointer(e: ReactPointerEvent<HTMLElement> | ReactMouseEvent<HTMLElement>) {
	const el = e.currentTarget;
	const { clientX, clientY } = e;
	const prev = glowRafMap.get(el);
	if (prev !== undefined) cancelAnimationFrame(prev);
	const id = requestAnimationFrame(() => {
		glowRafMap.delete(el);
		const rect = el.getBoundingClientRect();
		el.style.setProperty("--mx", `${clientX - rect.left}px`);
		el.style.setProperty("--my", `${clientY - rect.top}px`);
	});
	glowRafMap.set(el, id);
}

/* ===== Click Helper: Ripple (au-ripple-choice) ===== */
export function spawnRipple(el: HTMLElement | null, clientX: number, clientY: number) {
	if (!el || typeof document === "undefined") return;
	if (document.documentElement.getAttribute("data-fx-au-ripple-choice") !== "on") return;
	if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
	const rect = el.getBoundingClientRect();
	const size = Math.max(rect.width, rect.height, 44) * 0.65;
	const dot = document.createElement("span");
	dot.className = "lh-fx-ripple-dot";
	dot.style.width = `${size}px`;
	dot.style.height = `${size}px`;
	dot.style.left = `${clientX - rect.left}px`;
	dot.style.top = `${clientY - rect.top}px`;
	el.appendChild(dot);
	window.setTimeout(() => {
		dot.remove();
	}, 600);
}

/* ===== 1. Shiny Text (rb-shiny) ===== */
export function ShinyText({
	active,
	live = false,
	className = "",
	style,
	children,
}: {
	active?: boolean;
	live?: boolean;
	className?: string;
	style?: CSSProperties;
	children: ReactNode;
}) {
	const enabled = useUiEffect("rb-shiny");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	return (
		<span
			data-lh-shiny-live={on && live ? "true" : undefined}
			className={`${on ? "lh-fx-shiny " : ""}${className}`}
			style={style}
		>
			{children}
		</span>
	);
}

/* ===== 2. Blur Reveal (rb-blur-reveal) ===== */
export function BlurReveal({
	active,
	className = "",
	style,
	children,
}: {
	active?: boolean;
	className?: string;
	style?: CSSProperties;
	children: ReactNode;
}) {
	const enabled = useUiEffect("rb-blur-reveal");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	return (
		<div className={`${on ? "lh-fx-blur-reveal " : ""}${className}`} style={style}>
			{children}
		</div>
	);
}

/* ===== 3. Text Pressure (rb-text-pressure) ===== */
const NO_POINTER = Number.NaN;

function TextPressureGlyph({
	ch,
	idx,
	mouseX,
	centersRef,
	intensity,
	useShiny,
	registerRef,
}: {
	ch: string;
	idx: number;
	mouseX: MotionValue<number>;
	centersRef: RefObject<number[]>;
	intensity: number;
	useShiny: boolean;
	registerRef: (idx: number, el: HTMLSpanElement | null) => void;
}) {
	const boost = useTransform(mouseX, (x) => {
		if (!Number.isFinite(x)) return 0;
		const cx = centersRef.current?.[idx] ?? 0;
		return Math.max(0, 1 - Math.abs(x - cx) / 110);
	});
	const rawScale = useTransform(boost, (b) => 1 + b * 0.2 * intensity);
	const rawY = useTransform(boost, (b) => -b * 4 * intensity);
	const scale = useSpring(rawScale, { stiffness: 360, damping: 32 });
	const y = useSpring(rawY, { stiffness: 360, damping: 32 });

	return (
		<motion.span
			ref={(el) => {
				registerRef(idx, el);
			}}
			className={`inline-block ${useShiny ? "lh-fx-shiny" : ""}`}
			style={{
				whiteSpace: "pre",
				scale,
				y,
			}}
		>
			{ch}
		</motion.span>
	);
}

export function TextPressure({
	text,
	active,
	shiny,
	className = "",
	style,
}: {
	text: string;
	active?: boolean;
	shiny?: boolean;
	className?: string;
	style?: CSSProperties;
}) {
	const enabled = useUiEffect("rb-text-pressure");
	const shinyEnabled = useUiEffect("rb-shiny");
	const intensity = useUiEffectIntensity();
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const useShiny = (shiny ?? shinyEnabled) && !reduced;

	const mouseX = useMotionValue<number>(NO_POINTER);
	const ref = useRef<HTMLDivElement>(null);
	const glyphRefs = useRef<(HTMLSpanElement | null)[]>([]);
	const centersRef = useRef<number[]>([]);
	const rectLeftRef = useRef(0);
	const pendingXRef = useRef<number | null>(null);
	const lastXRef = useRef<number | null>(null);
	const rafRef = useRef(0);

	const registerGlyphRef = useCallback((idx: number, el: HTMLSpanElement | null) => {
		glyphRefs.current[idx] = el;
	}, []);

	const measureCenters = useCallback(() => {
		const el = ref.current;
		if (!el) return;
		const r = el.getBoundingClientRect();
		rectLeftRef.current = r.left;
		centersRef.current = glyphRefs.current.map((span, idx) => {
			if (span) {
				const sr = span.getBoundingClientRect();
				return sr.left - r.left + sr.width / 2;
			}
			return ((idx + 0.5) / Math.max(1, text.length)) * Math.max(1, r.width);
		});
	}, [text]);

	useEffect(() => {
		if (!on) {
			if (rafRef.current) {
				cancelAnimationFrame(rafRef.current);
				rafRef.current = 0;
			}
			lastXRef.current = null;
			mouseX.set(NO_POINTER);
			return;
		}
		const el = ref.current;
		if (!el) return;
		measureCenters();
		const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measureCenters) : null;
		ro?.observe(el);
		return () => {
			ro?.disconnect();
			if (rafRef.current) {
				cancelAnimationFrame(rafRef.current);
				rafRef.current = 0;
			}
		};
	}, [on, measureCenters, mouseX]);

	if (!on) {
		return (
			<div className={className} style={style}>
				{useShiny ? <span className="lh-fx-shiny">{text}</span> : text}
			</div>
		);
	}

	return (
		<div
			ref={ref}
			onPointerEnter={measureCenters}
			onPointerMove={(e) => {
				pendingXRef.current = e.clientX - rectLeftRef.current;
				if (rafRef.current === 0) {
					rafRef.current = requestAnimationFrame(() => {
						rafRef.current = 0;
						const nextX = pendingXRef.current;
						if (
							nextX === null ||
							lastXRef.current === null ||
							Math.abs(nextX - lastXRef.current) >= 1.5
						) {
							lastXRef.current = nextX;
							mouseX.set(nextX === null ? NO_POINTER : nextX);
						}
					});
				}
			}}
			onPointerLeave={() => {
				if (rafRef.current) {
					cancelAnimationFrame(rafRef.current);
					rafRef.current = 0;
				}
				pendingXRef.current = null;
				lastXRef.current = null;
				mouseX.set(NO_POINTER);
			}}
			className={`flex flex-wrap items-center ${className}`}
			style={style}
		>
			{[...text].map((ch, idx) => (
				<TextPressureGlyph
					key={`${idx}-${ch}`}
					ch={ch}
					idx={idx}
					mouseX={mouseX}
					centersRef={centersRef}
					intensity={intensity}
					useShiny={useShiny}
					registerRef={registerGlyphRef}
				/>
			))}
		</div>
	);
}

/* ===== 4. Background Beams (ac-beams) ===== */
export function BackgroundBeams({
	active,
	idPrefix,
	className = "",
}: {
	active?: boolean;
	idPrefix?: string;
	className?: string;
}) {
	const enabled = useUiEffect("ac-beams");
	const reduced = useClientReducedMotion();
	const rawId = useId();
	const safeId = (idPrefix ?? rawId).replace(/[^a-zA-Z0-9_-]/g, "");
	const gid = `lh-fx-beam-${safeId}`;
	if (!(active ?? enabled) || reduced) return null;
	return (
		<div aria-hidden="true" data-lh-decorative-fx="" className={`pointer-events-none absolute inset-0 overflow-hidden [contain:strict] ${className}`}>
			<svg viewBox="0 0 1000 700" preserveAspectRatio="none" className="h-full w-full">
				<defs>
					<linearGradient id={gid} x1="0%" y1="0%" x2="100%" y2="0%">
						<stop offset="0%" stopColor="var(--lh-accent)" stopOpacity="0" />
						<stop offset="50%" stopColor="var(--lh-accent)" stopOpacity="0.9" />
						<stop offset="100%" stopColor="var(--lh-success)" stopOpacity="0.85" />
					</linearGradient>
				</defs>
				<path className="lh-fx-beam" stroke={`url(#${gid})`} d="M-40,120 C240,55 430,270 1040,135" />
				<path className="lh-fx-beam lh-fx-beam-2" stroke={`url(#${gid})`} d="M-60,420 C260,295 585,540 1060,360" />
				<path className="lh-fx-beam lh-fx-beam-3" stroke={`url(#${gid})`} d="M140,-40 C380,260 660,175 910,740" />
			</svg>
		</div>
	);
}

/* ===== 5. 3D Tilt Card (ac-tilt-card) ===== */
export function TiltCard({
	active,
	className = "",
	style,
	onClick,
	children,
}: {
	active?: boolean;
	className?: string;
	style?: CSSProperties;
	onClick?: () => void;
	children: ReactNode;
}) {
	const enabled = useUiEffect("ac-tilt-card");
	const intensity = useUiEffectIntensity();
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const rx = useMotionValue(0);
	const ry = useMotionValue(0);
	const srx = useSpring(rx, { stiffness: 260, damping: 20 });
	const sry = useSpring(ry, { stiffness: 260, damping: 20 });
	const transform = useMotionTemplate`perspective(760px) rotateX(${srx}deg) rotateY(${sry}deg)`;

	return (
		<motion.div
			className={className}
			style={{ ...style, ...(on ? { transform, transformStyle: "preserve-3d" } : {}) }}
			onPointerMove={(e) => {
				trackGlowPointer(e);
				if (on) {
					const r = e.currentTarget.getBoundingClientRect();
					const px = (e.clientX - r.left) / Math.max(1, r.width);
					const py = (e.clientY - r.top) / Math.max(1, r.height);
					rx.set((0.5 - py) * 10 * intensity);
					ry.set((px - 0.5) * 12 * intensity);
				}
			}}
			onPointerLeave={() => {
				rx.set(0);
				ry.set(0);
			}}
			onClick={onClick}
		>
			{children}
		</motion.div>
	);
}

/* ===== 6. Tracing Beam (ac-tracing-beam) ===== */
const noopSubscribe = () => () => {};
const TRANSCRIPT_SCROLL_SELECTOR = '[role="log"] > div.overflow-auto';

function getCssScrollTimelineSnapshot(): boolean {
	return (
		typeof CSS !== "undefined" &&
		typeof CSS.supports === "function" &&
		CSS.supports("timeline-scope", "--a") &&
		CSS.supports("animation-timeline", "scroll()")
	);
}

const scrollableObservers = new WeakMap<
	HTMLElement,
	{
		count: number;
		ro: ResizeObserver | null;
		observedChild: Element | null;
		timer: ReturnType<typeof setTimeout> | null;
		update: () => void;
	}
>();

function releaseScrollableMarker(scrollEl: HTMLElement) {
	const entry = scrollableObservers.get(scrollEl);
	if (!entry) return;
	entry.count--;
	if (entry.count > 0) return;
	if (entry.timer !== null) {
		clearTimeout(entry.timer);
		entry.timer = null;
	}
	entry.ro?.disconnect();
	scrollableObservers.delete(scrollEl);
	scrollEl.removeAttribute("data-lh-scrollable");
}

function retainScrollableMarker(scrollEl: HTMLElement): () => void {
	const existing = scrollableObservers.get(scrollEl);
	if (existing) {
		existing.count++;
		existing.update();
		return () => releaseScrollableMarker(scrollEl);
	}
	const update = () => {
		const entry = scrollableObservers.get(scrollEl);
		if (!entry) return;
		const firstChild = scrollEl.firstElementChild;
		if (firstChild !== entry.observedChild && entry.ro) {
			if (entry.observedChild) entry.ro.unobserve(entry.observedChild);
			entry.observedChild = firstChild;
			if (firstChild) entry.ro.observe(firstChild);
		}
		const next = scrollEl.scrollHeight - scrollEl.clientHeight > 1 ? "true" : "false";
		if (scrollEl.getAttribute("data-lh-scrollable") !== next) {
			scrollEl.setAttribute("data-lh-scrollable", next);
		}
	};
	const scheduleUpdate = () => {
		const entry = scrollableObservers.get(scrollEl);
		if (!entry || entry.timer !== null) return;
		entry.timer = setTimeout(() => {
			entry.timer = null;
			update();
		}, 200);
	};
	const ro = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleUpdate) : null;
	const entry = {
		count: 1,
		ro,
		observedChild: null as Element | null,
		timer: null as ReturnType<typeof setTimeout> | null,
		update,
	};
	scrollableObservers.set(scrollEl, entry);
	ro?.observe(scrollEl);
	const firstChild = scrollEl.firstElementChild;
	if (firstChild) {
		entry.observedChild = firstChild;
		ro?.observe(firstChild);
	}
	update();
	return () => releaseScrollableMarker(scrollEl);
}

function useTranscriptScrollableMarker(
	active: boolean,
	anchorRef: RefObject<HTMLElement | null>,
	container?: HTMLElement | null,
) {
	useEffect(() => {
		if (!active) return;
		const scope = anchorRef.current?.closest?.("[data-page-main-body]") ?? null;
		const scrollEl =
			container ?? scope?.querySelector<HTMLElement>(TRANSCRIPT_SCROLL_SELECTOR) ?? null;
		if (!scrollEl) return;
		return retainScrollableMarker(scrollEl);
	}, [active, anchorRef, container]);
}

function TracingBeamGradient({ gradId }: { gradId: string }) {
	return (
		<svg className="h-full w-full" preserveAspectRatio="none" viewBox="0 0 2 100">
			<defs>
				<linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor="var(--lh-accent)" stopOpacity="0.45" />
					<stop offset="55%" stopColor="var(--lh-success)" stopOpacity="0.95" />
					<stop offset="100%" stopColor="var(--lh-warning)" stopOpacity="1" />
				</linearGradient>
			</defs>
			<rect x="0" y="0" width="2" height="100" fill={`url(#${gradId})`} />
		</svg>
	);
}

function TracingBeamCss({
	gradId,
	container,
	className,
}: {
	gradId: string;
	container: HTMLElement;
	className: string;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	useTranscriptScrollableMarker(true, rootRef, container);
	return (
		<div
			ref={rootRef}
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`pointer-events-none absolute inset-y-0 left-0.5 z-20 flex w-6 flex-col items-center overflow-hidden py-3 [contain:layout_paint] ${className}`}
		>
			<div
				className="relative h-full w-[2px] rounded-full"
				style={{ background: "color-mix(in oklab, var(--lh-accent) 18%, transparent)" }}
			>
				<div className="lh-fx-trace-fill-css absolute inset-0 origin-top overflow-hidden rounded-full">
					<TracingBeamGradient gradId={gradId} />
				</div>
				<div className="lh-fx-trace-beacon-track pointer-events-none absolute inset-0 overflow-visible">
					<span
						className="absolute top-0 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-(--lh-accent) bg-card"
						style={{
							boxShadow: "0 0 10px color-mix(in oklab, var(--lh-accent) 80%, transparent)",
						}}
					/>
				</div>
			</div>
		</div>
	);
}

function TracingBeamJs({
	gradId,
	container,
	containerRef,
	controlledProgress,
	className,
}: {
	gradId: string;
	container?: HTMLElement | null;
	containerRef?: RefObject<HTMLElement | null>;
	controlledProgress?: number;
	className: string;
}) {
	const progress = useContainerScrollProgress(true, containerRef, controlledProgress, container);
	const trackRef = useRef<HTMLDivElement>(null);
	const trackHeight = useMotionValue(0);

	useEffect(() => {
		const el = trackRef.current;
		if (!el) return;
		const update = () => trackHeight.set(el.clientHeight);
		update();
		const ro = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
		ro?.observe(el);
		return () => ro?.disconnect();
	}, [trackHeight]);

	const dotY = useTransform([progress, trackHeight], (values: number[]) => (values[0] ?? 0) * (values[1] ?? 0) - 4);

	return (
		<div
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`pointer-events-none absolute inset-y-0 left-0.5 z-20 flex w-6 flex-col items-center overflow-hidden py-3 [contain:layout_paint] ${className}`}
		>
			<div
				ref={trackRef}
				className="relative h-full w-[2px] rounded-full"
				style={{ background: "color-mix(in oklab, var(--lh-accent) 18%, transparent)" }}
			>
				<motion.div className="absolute inset-0 origin-top overflow-hidden rounded-full" style={{ scaleY: progress }}>
					<TracingBeamGradient gradId={gradId} />
				</motion.div>
				<motion.span
					className="absolute top-0 left-1/2 size-2 -translate-x-1/2 rounded-full border-2 border-(--lh-accent) bg-card"
					style={{
						y: dotY,
						boxShadow: "0 0 10px color-mix(in oklab, var(--lh-accent) 80%, transparent)",
					}}
				/>
			</div>
		</div>
	);
}

export function TracingBeam({
	active,
	container,
	containerRef,
	progress: controlledProgress,
	className = "",
}: {
	active?: boolean;
	container?: HTMLElement | null;
	containerRef?: RefObject<HTMLElement | null>;
	progress?: number;
	className?: string;
}) {
	const enabled = useUiEffect("ac-tracing-beam");
	const reduced = useClientReducedMotion();
	const cssSupported = useSyncExternalStore(noopSubscribe, getCssScrollTimelineSnapshot, () => false);
	const on = (active ?? enabled) && !reduced;
	const rawId = useId();
	const gradId = `lh-fx-trace-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

	if (!on) return null;
	const canUseCssTimeline =
		cssSupported &&
		typeof controlledProgress !== "number" &&
		!containerRef &&
		Boolean(
			container &&
				typeof container.matches === "function" &&
				container.matches(TRANSCRIPT_SCROLL_SELECTOR) &&
				container.closest?.("[data-page-main-body]"),
		);
	if (canUseCssTimeline && container) {
		return <TracingBeamCss gradId={gradId} container={container} className={className} />;
	}
	return (
		<TracingBeamJs
			gradId={gradId}
			container={container}
			containerRef={containerRef}
			controlledProgress={controlledProgress}
			className={className}
		/>
	);
}

/* ===== 7. Sliding Number (mp-sliding-num) ===== */
export function SlidingNumber({
	value,
	active,
	className = "",
}: {
	value: string | number;
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("mp-sliding-num");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const text = String(value);
	if (!on) return <span className={`tabular-nums ${className}`}>{text}</span>;
	return (
		<span className={`inline-flex overflow-hidden align-bottom tabular-nums ${className}`}>
			<AnimatePresence mode="popLayout" initial={false}>
				<motion.span
					key={text}
					initial={{ y: "65%", opacity: 0 }}
					animate={{ y: "0%", opacity: 1 }}
					exit={{ y: "-65%", opacity: 0 }}
					transition={{ duration: 0.18, ease: APPLE_EASE }}
					className="inline-block"
				>
					{text}
				</motion.span>
			</AnimatePresence>
		</span>
	);
}

/* ===== 8. Progressive Blur Edge (mp-progressive-blur) ===== */
export function ProgressiveBlurEdge({
	edge,
	active,
	className = "",
	style,
}: {
	edge: "top" | "bottom";
	active?: boolean;
	className?: string;
	style?: CSSProperties;
}) {
	const enabled = useUiEffect("mp-progressive-blur");
	const reduced = useClientReducedMotion();
	const cssSupported = useSyncExternalStore(noopSubscribe, getCssScrollTimelineSnapshot, () => false);
	const on = active ?? enabled;
	const edgeRef = useRef<HTMLDivElement>(null);
	useTranscriptScrollableMarker(on && !reduced && cssSupported, edgeRef);
	if (!on) return null;
	const edgeCls = edge === "top" ? "top-0 lh-fx-prog-top" : "bottom-0 lh-fx-prog-bot";
	return (
		<div
			ref={edgeRef}
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`pointer-events-none absolute inset-x-0 z-10 h-7 ${edgeCls} ${className}`}
			style={style}
		/>
	);
}

/* ===== 9. Text Morph (mp-text-morph) ===== */
export function TextMorph({
	text,
	morphKey,
	active,
	className = "",
}: {
	text: string;
	morphKey?: string | number;
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("mp-text-morph");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	if (!on) return <span className={className}>{text}</span>;
	return (
		<span className={`inline-flex items-center overflow-hidden ${className}`}>
			<AnimatePresence mode="popLayout" initial={false}>
				<motion.span
					key={morphKey ?? text}
					initial={{ opacity: 0, y: 6 }}
					animate={{ opacity: 1, y: 0 }}
					exit={{ opacity: 0, y: -6 }}
					transition={{ duration: 0.18, ease: APPLE_EASE }}
					className="inline-block"
				>
					{text}
				</motion.span>
			</AnimatePresence>
		</span>
	);
}

/* ===== 10. Magnetic Pill (mp-magnetic-pill) ===== */
export function MagneticPill({
	active,
	className = "",
	style,
	onClick,
	ariaLabel,
	children,
}: {
	active?: boolean;
	className?: string;
	style?: CSSProperties;
	onClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
	ariaLabel?: string;
	children: ReactNode;
}) {
	const enabled = useUiEffect("mp-magnetic-pill");
	const intensity = useUiEffectIntensity();
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;

	const rawX = useMotionValue(0);
	const rawY = useMotionValue(0);
	const gx = useMotionValue(50);
	const gy = useMotionValue(50);
	const x = useSpring(rawX, { stiffness: 360, damping: 20, mass: 0.35 });
	const y = useSpring(rawY, { stiffness: 360, damping: 20, mass: 0.35 });
	const [hovered, setHovered] = useState(false);

	const sheen = useMotionTemplate`radial-gradient(64px circle at ${gx}% ${gy}%, color-mix(in oklab, var(--lh-accent) 34%, transparent), transparent 72%)`;

	const onMove = (e: ReactPointerEvent<HTMLElement>) => {
		if (!on) return;
		const r = e.currentTarget.getBoundingClientRect();
		const px = (e.clientX - r.left) / Math.max(1, r.width);
		const py = (e.clientY - r.top) / Math.max(1, r.height);
		rawX.set(clamp((px - 0.5) * 12 * intensity, -7, 7));
		rawY.set(clamp((py - 0.5) * 8 * intensity, -5, 5));
		gx.set(px * 100);
		gy.set(py * 100);
	};

	const onLeave = () => {
		setHovered(false);
		rawX.set(0);
		rawY.set(0);
	};

	const baseStyle: MotionStyle = {
		backgroundColor: "color-mix(in oklab, var(--lh-accent) 14%, transparent)",
		borderColor: "color-mix(in oklab, var(--lh-accent) 34%, var(--border))",
		color: "var(--foreground)",
		...style,
		...(on ? { x, y } : {}),
	};

	const baseCls = `relative inline-flex items-center gap-1.5 overflow-hidden rounded-full border px-2.5 py-0.5 text-xs font-medium select-none ${onClick ? "cursor-pointer" : ""} ${className}`;

	const inner = (
		<>
			{on && (
				<motion.span
					aria-hidden="true"
					className="pointer-events-none absolute inset-0 rounded-full transition-opacity duration-200"
					style={{ background: sheen, opacity: hovered ? 1 : 0 }}
				/>
			)}
			<span className="relative z-10 inline-flex items-center gap-1.5">{children}</span>
		</>
	);

	if (onClick) {
		return (
			<motion.button
				type="button"
				aria-label={ariaLabel}
				onClick={onClick}
				onPointerEnter={() => on && setHovered(true)}
				onPointerMove={onMove}
				onPointerLeave={onLeave}
				whileTap={on ? { scale: 0.96 } : undefined}
				className={baseCls}
				style={baseStyle}
			>
				{inner}
			</motion.button>
		);
	}

	return (
		<motion.span
			onPointerEnter={() => on && setHovered(true)}
			onPointerMove={onMove}
			onPointerLeave={onLeave}
			className={baseCls}
			style={baseStyle}
		>
			{inner}
		</motion.span>
	);
}

function useGridPresence(open: boolean, enabled: boolean, durationMs = 220) {
	// A non-visual renderer can lack the frame clock used by this transition.
	// Keep the panel interactive without changing the user's motion preference.
	const animate = enabled && typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
	const [rendered, setRendered] = useState(open);
	const [shown, setShown] = useState(open);
	useEffect(() => {
		if (!animate) {
			setRendered(open);
			setShown(open);
			return;
		}
		if (open) {
			setRendered(true);
			const raf = requestAnimationFrame(() => setShown(true));
			return () => cancelAnimationFrame(raf);
		}
		setShown(false);
		const timer = setTimeout(() => setRendered(false), durationMs);
		return () => clearTimeout(timer);
	}, [open, animate, durationMs]);
	// Retain the exiting DOM for animation, but make it inert in the same
	// commit that collapses the trigger, before any effects or focus work.
	return { rendered: animate ? rendered : open, shown: open && (!animate || shown) };
}

/* ===== 11. Expandable Panel (cu-expandable-card) ===== */
export function ExpandablePanel({
	open,
	active,
	className = "",
	children,
}: {
	open: boolean;
	active?: boolean;
	className?: string;
	children: ReactNode;
}) {
	const enabled = useUiEffect("cu-expandable-card");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const { rendered, shown } = useGridPresence(open, on);
	if (!on) return open ? <div className={className}>{children}</div> : null;
	if (!rendered) return null;
	return (
		<div
			aria-hidden={!shown || undefined}
			inert={!shown || undefined}
			className={`grid transition-[grid-template-rows,opacity] duration-[220ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none ${shown ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0"} ${className}`}
		>
			<div className="min-h-0 overflow-hidden">{children}</div>
		</div>
	);
}

/* ===== 12. Shift Card (cu-shift-card) ===== */
export function ShiftCard({
	active,
	actions,
	actionHint = "悬停查看快捷操作",
	className = "",
	style,
	onPointerMove,
	children,
}: {
	active?: boolean;
	actions?: ReactNode;
	actionHint?: string;
	className?: string;
	style?: CSSProperties;
	onPointerMove?: (e: ReactPointerEvent<HTMLDivElement>) => void;
	children: ReactNode;
}) {
	const enabled = useUiEffect("cu-shift-card");
	const intensity = useUiEffectIntensity();
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const [open, setOpen] = useState(false);

	return (
		<motion.div
			className={`group relative overflow-hidden rounded-xl border border-border bg-card ${className}`}
			style={{
				...style,
				borderColor: open && on ? "color-mix(in oklab, var(--lh-accent) 55%, var(--border))" : undefined,
			}}
			animate={on ? { y: open ? -3 * intensity : 0 } : { y: 0 }}
			transition={{ duration: 0.22, ease: APPLE_EASE }}
			onPointerMove={onPointerMove}
			onPointerEnter={() => on && setOpen(true)}
			onPointerLeave={() => setOpen(false)}
			onFocus={() => on && setOpen(true)}
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
			}}
		>
			<div className="relative z-10">{children}</div>
			{on && actions && (
				<div
					aria-hidden={!open || undefined}
					inert={!open || undefined}
					className={`relative z-10 grid transition-[grid-template-rows,opacity] duration-[220ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none ${open ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0"}`}
				>
					<div className="min-h-0 overflow-hidden">
						<div
							className="flex items-center justify-between gap-2 border-t border-border px-3.5 py-2 text-xs text-muted-foreground"
							style={{ backgroundColor: "color-mix(in oklab, var(--lh-accent) 8%, var(--card))" }}
						>
							<span className="truncate">{actionHint}</span>
							<div className="flex shrink-0 items-center gap-1.5">{actions}</div>
						</div>
					</div>
				</div>
			)}
		</motion.div>
	);
}

/* ===== 13. Spring Disclosure (au-spring-collapse) ===== */
export function SpringDisclosure({
	open,
	active,
	className = "",
	children,
}: {
	open: boolean;
	active?: boolean;
	className?: string;
	children: ReactNode;
}) {
	const enabled = useUiEffect("au-spring-collapse");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const { rendered, shown } = useGridPresence(open, on);
	if (!on) return open ? <div className={className}>{children}</div> : null;
	if (!rendered) return null;
	return (
		<div
			aria-hidden={!shown || undefined}
			inert={!shown || undefined}
			className={`grid transition-[grid-template-rows,opacity] duration-[220ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none ${shown ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0"} ${className}`}
		>
			<div
				className={`min-h-0 overflow-hidden transition-transform duration-[220ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none ${shown ? "translate-y-0" : "-translate-y-1"}`}
			>
				{children}
			</div>
		</div>
	);
}

/* ===== 14. Animated Check (au-animated-check) ===== */
export function AnimatedCheck({
	checked,
	active,
	className = "",
}: {
	checked: boolean;
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("au-animated-check");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	return (
		<span
			className={`grid size-4 shrink-0 place-items-center rounded-full border transition-colors ${className}`}
			style={
				checked
					? {
							borderColor: "var(--lh-accent)",
							backgroundColor: "var(--lh-accent)",
							color: "var(--primary-foreground)",
					  }
					: { borderColor: "var(--muted-foreground)" }
			}
		>
			{checked &&
				(on ? (
					<motion.svg viewBox="0 0 16 16" className="size-3" fill="none">
						<motion.path
							d="M3.5 8.5L6.5 11.5L12.5 4.8"
							stroke="currentColor"
							strokeWidth="2.2"
							strokeLinecap="round"
							strokeLinejoin="round"
							initial={{ pathLength: 0 }}
							animate={{ pathLength: 1 }}
							transition={{ duration: 0.28, ease: "easeOut" }}
						/>
					</motion.svg>
				) : (
					<Check className="size-3" strokeWidth={2.5} />
				))}
		</span>
	);
}

/* ===== 15. 3D Flip Card (au-flip-card) ===== */
export function FlipCard({
	active,
	front,
	back,
	flipped: controlledFlipped,
	defaultFlipped = false,
	onFlipChange,
	frontLabel = "翻看解答",
	backLabel = "翻回题目",
	className = "",
	style,
}: {
	active?: boolean;
	front: ReactNode;
	back: ReactNode;
	flipped?: boolean;
	defaultFlipped?: boolean;
	onFlipChange?: (next: boolean) => void;
	frontLabel?: string;
	backLabel?: string;
	className?: string;
	style?: CSSProperties;
}) {
	const enabled = useUiEffect("au-flip-card");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;

	const [internalFlipped, setInternalFlipped] = useState(defaultFlipped);
	const isControlled = typeof controlledFlipped === "boolean";
	const flipped = isControlled ? controlledFlipped : internalFlipped;

	const toggle = useCallback(() => {
		const next = !flipped;
		if (!isControlled) setInternalFlipped(next);
		onFlipChange?.(next);
	}, [flipped, isControlled, onFlipChange]);

	if (!on) {
		return (
			<div className={`flex flex-col gap-2 ${className}`} style={style}>
				<div className="rounded-xl border border-border bg-card p-4 text-card-foreground">
					{flipped ? back : front}
				</div>
				<div className="flex justify-end">
					<button
						type="button"
						aria-pressed={flipped}
						aria-label={flipped ? backLabel : frontLabel}
						onClick={toggle}
						className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent"
					>
						<RotateCcw className="size-3" aria-hidden="true" />
						{flipped ? backLabel : frontLabel}
					</button>
				</div>
			</div>
		);
	}

	return (
		<div className={`relative flex flex-col gap-2 ${className}`} style={{ perspective: "1200px", ...style }}>
			<motion.div
				animate={{ rotateY: flipped ? 180 : 0 }}
				transition={{ type: "spring", stiffness: 300, damping: 32, mass: 0.7 }}
				className="grid w-full"
				style={{ transformStyle: "preserve-3d" }}
			>
				<div
					aria-hidden={flipped}
					inert={flipped ? true : undefined}
					className="col-start-1 row-start-1 flex flex-col justify-between overflow-hidden rounded-xl border border-border bg-card p-4 text-card-foreground"
					style={{
						backfaceVisibility: "hidden",
						WebkitBackfaceVisibility: "hidden",
						pointerEvents: flipped ? "none" : "auto",
					}}
				>
					<div>{front}</div>
				</div>
				<div
					aria-hidden={!flipped}
					inert={!flipped ? true : undefined}
					className="col-start-1 row-start-1 flex flex-col justify-between overflow-hidden rounded-xl border p-4 text-card-foreground"
					style={{
						backgroundImage: "linear-gradient(160deg, color-mix(in oklab, var(--lh-success) 12%, var(--card)), var(--card) 60%)",
						borderColor: "color-mix(in oklab, var(--lh-success) 48%, var(--border))",
						backfaceVisibility: "hidden",
						WebkitBackfaceVisibility: "hidden",
						transform: "rotateY(180deg)",
						pointerEvents: flipped ? "auto" : "none",
					}}
				>
					<div>{back}</div>
				</div>
			</motion.div>
			<div className="flex justify-end">
				<button
					type="button"
					aria-pressed={flipped}
					aria-label={flipped ? backLabel : frontLabel}
					onClick={toggle}
					className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border bg-card px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
					style={{
						borderColor: flipped
							? "color-mix(in oklab, var(--lh-success) 52%, var(--border))"
							: "color-mix(in oklab, var(--lh-accent) 48%, var(--border))",
					}}
				>
					<RotateCcw className="size-3" aria-hidden="true" />
					{flipped ? backLabel : frontLabel}
				</button>
			</div>
		</div>
	);
}

/* ===== 16. Liquid Button (au-liquid-button) ===== */
export type LiquidButtonProps = Omit<
	ButtonHTMLAttributes<HTMLButtonElement>,
	"onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart" | "onAnimationEnd" | "onAnimationIteration"
> & {
	active?: boolean;
	variant?: "accent" | "success";
	ariaLabel?: string;
};

export const LiquidButton = forwardRef<HTMLButtonElement, LiquidButtonProps>(function LiquidButton(
	{
		active,
		variant = "accent",
		type = "button",
		disabled = false,
		ariaLabel,
		className = "",
		style,
		children,
		onPointerEnter,
		onPointerLeave,
		onFocus,
		onBlur,
		...rest
	},
	ref,
) {
	const enabled = useUiEffect("au-liquid-button");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const [hovered, setHovered] = useState(false);

	const accentVar = variant === "success" ? "var(--lh-success)" : "var(--lh-accent)";
	const fillVar = variant === "success" ? "var(--lh-fx-btn-success-fill, var(--lh-success))" : "var(--lh-fx-btn-fill, var(--lh-accent))";
	const softBg = `color-mix(in oklab, ${accentVar} 14%, transparent)`;
	const softBorder = `color-mix(in oklab, ${accentVar} 44%, var(--border))`;
	const resolvedAriaLabel = ariaLabel ?? rest["aria-label"];

	if (!on) {
		return (
			<button
				{...rest}
				ref={ref}
				type={type}
				disabled={disabled}
				aria-label={resolvedAriaLabel}
				onPointerEnter={onPointerEnter}
				onPointerLeave={onPointerLeave}
				onFocus={onFocus}
				onBlur={onBlur}
				className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-4 py-2 text-sm font-medium text-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
				style={{
					backgroundColor: softBg,
					borderColor: softBorder,
					...style,
				}}
			>
				{children}
			</button>
		);
	}

	const showWave = hovered && !disabled;

	return (
		<motion.button
			{...rest}
			ref={ref}
			type={type}
			disabled={disabled}
			aria-label={resolvedAriaLabel}
			onPointerEnter={(e) => {
				setHovered(true);
				onPointerEnter?.(e);
			}}
			onPointerLeave={(e) => {
				setHovered(false);
				onPointerLeave?.(e);
			}}
			onFocus={(e) => {
				setHovered(true);
				onFocus?.(e);
			}}
			onBlur={(e) => {
				setHovered(false);
				onBlur?.(e);
			}}
			whileTap={disabled ? undefined : { scale: 0.96 }}
			className={`relative inline-flex cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-xl border px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
			style={{
				backgroundColor: softBg,
				borderColor: showWave ? fillVar : softBorder,
				color: showWave ? "var(--primary-foreground)" : "var(--foreground)",
				transition: "color 220ms ease, border-color 220ms ease",
				...style,
			}}
		>
			<motion.span
				aria-hidden="true"
				className="pointer-events-none absolute inset-x-0 bottom-0 h-full"
				initial={false}
				animate={{ y: showWave ? "0%" : "185%" }}
				transition={{ type: "spring", stiffness: 210, damping: 24 }}
			>
				<motion.svg
					viewBox="0 0 240 28"
					preserveAspectRatio="none"
					className="absolute bottom-[calc(100%-2px)] left-0 h-[18px] w-[200%]"
					animate={showWave ? { x: ["0%", "-50%"] } : { x: "0%" }}
					transition={showWave ? { duration: 2.2, repeat: Infinity, ease: "linear" } : { duration: 0.15 }}
				>
					<path
						d="M0,14 C30,2 60,26 90,14 C120,2 150,26 180,14 C210,2 240,26 240,14 L240,28 L0,28 Z"
						fill={fillVar}
						fillOpacity="0.58"
					/>
				</motion.svg>
				<motion.svg
					viewBox="0 0 240 28"
					preserveAspectRatio="none"
					className="absolute bottom-[calc(100%-2px)] left-0 h-[14px] w-[200%]"
					animate={showWave ? { x: ["-50%", "0%"] } : { x: "0%" }}
					transition={showWave ? { duration: 1.5, repeat: Infinity, ease: "linear" } : { duration: 0.15 }}
				>
					<path
						d="M0,14 C30,26 60,2 90,14 C120,26 150,2 180,14 C210,26 240,2 240,14 L240,28 L0,28 Z"
						fill={fillVar}
					/>
				</motion.svg>
				<span className="block h-full w-full" style={{ backgroundColor: fillVar }} />
			</motion.span>
			<span className="relative z-10 inline-flex items-center gap-1.5">{children}</span>
		</motion.button>
	);
});

/* ===== 17. Ambient Pulse Frame (ld-ambient-pulse) ===== */
export function AmbientPulseFrame({
	active,
	className = "",
}: {
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("ld-ambient-pulse");
	const reduced = useClientReducedMotion();
	if (!(active ?? enabled) || reduced) return null;
	return (
		<div
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`lh-fx-ambient-pulse pointer-events-none fixed inset-0 z-[1] ${className}`}
		/>
	);
}

/* ========================================================================
   BATCH-2 PRIMITIVES (9 curated effects)
   ======================================================================== */

/* ===== 18. Marker Highlighter (b2-rb-highlighter) ===== */
export function MarkerHighlighter({
	active,
	className = "",
	children,
}: {
	active?: boolean;
	className?: string;
	children: ReactNode;
}) {
	const enabled = useUiEffect("b2-rb-highlighter");
	const on = active ?? enabled;
	if (!on) return <span className={className}>{children}</span>;
	return (
		<span className={`relative inline-block px-1 ${className}`}>
			<span
				aria-hidden="true"
				className="lh-fx-highlight-bar pointer-events-none absolute inset-x-0 bottom-[1px] h-[0.68em] rounded-[3px]"
			/>
			<span className="relative z-10 font-semibold">{children}</span>
		</span>
	);
}

/* ===== 19. Perspective Grid Overlay (b2-ac-perspective-grid) ===== */
export function PerspectiveGridOverlay({
	active,
	className = "",
}: {
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("b2-ac-perspective-grid");
	const reduced = useClientReducedMotion();
	if (!(active ?? enabled) || reduced) return null;
	return (
		<div
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`pointer-events-none absolute inset-0 overflow-hidden [contain:strict] ${className}`}
		>
			<div className="lh-fx-perspective-floor" />
			<div className="lh-fx-perspective-horizon absolute inset-x-0 bottom-[42%] h-px" />
		</div>
	);
}

/* ===== 20. Word Reel (b2-mp-word-reel) ===== */
export function WordReel({
	words,
	active,
	intervalMs = 2600,
	className = "",
}: {
	words: readonly string[];
	active?: boolean;
	intervalMs?: number;
	className?: string;
}) {
	const enabled = useUiEffect("b2-mp-word-reel");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced && words.length > 1;
	const [idx, setIdx] = useState(0);
	const safeInterval = Math.max(400, intervalMs);
	const reel = useRef<HTMLSpanElement>(null);

	useEffect(() => {
		const node = reel.current;
		if (!on || !node || typeof IntersectionObserver === "undefined") return;
		let visible = false;
		let timer: number | undefined;
		let remaining = words.length;
		const stop = () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", schedule);
			window.clearTimeout(timer);
			remaining = 0;
		};
		function schedule() {
			window.clearTimeout(timer);
			if (!remaining || !visible || document.hidden) return;
			timer = window.setTimeout(() => {
				if (!remaining || !visible || document.hidden) return;
				setIdx((prev) => (prev + 1) % words.length);
				if (--remaining) schedule();
				else stop();
			}, safeInterval);
		}
		const observer = new IntersectionObserver((entries) => {
			visible = entries.at(-1)?.isIntersecting ?? false;
			schedule();
		});
		observer.observe(node);
		document.addEventListener("visibilitychange", schedule);
		return stop;
	}, [on, words.length, safeInterval]);

	if (words.length === 0) return null;
	const safeIdx = idx < words.length ? idx : 0;
	const current = words[safeIdx] ?? words[0] ?? "";

	if (!on) {
		return <span className={className}>{words[0] ?? ""}</span>;
	}

	return (
		<span ref={reel} className={`relative inline-flex h-[1.4em] items-center overflow-hidden align-middle ${className}`}>
			<AnimatePresence mode="wait" initial={false}>
				<motion.span
					key={`${safeIdx}-${current}`}
					initial={{ y: "75%", opacity: 0 }}
					animate={{ y: "0%", opacity: 1 }}
					exit={{ y: "-75%", opacity: 0 }}
					transition={{ duration: 0.28, ease: [0.32, 0.72, 0, 1] }}
					className="inline-block truncate"
				>
					{current}
				</motion.span>
			</AnimatePresence>
		</span>
	);
}

/* ===== 21. Letter Spread (b2-mp-letter-spread) ===== */
export function LetterSpread({
	active,
	className = "",
	children,
}: {
	active?: boolean;
	className?: string;
	children: ReactNode;
}) {
	const enabled = useUiEffect("b2-mp-letter-spread");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	return (
		<span className={`${on ? "lh-fx-letter-spread " : ""}${className}`}>
			{children}
		</span>
	);
}

/* ===== 22. Corner Brackets (b2-cu-corner-brackets) ===== */
export function CornerBrackets({
	active,
	className = "",
}: {
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("b2-cu-corner-brackets");
	if (!(active ?? enabled)) return null;
	return (
		<div aria-hidden="true" data-lh-decorative-fx="" className={`pointer-events-none absolute inset-0 z-10 ${className}`}>
			<span
				className="lh-fx-corner-bracket top-1 left-1 rounded-tl-[4px]"
				style={{ borderTopWidth: 2, borderTopStyle: "solid", borderLeftWidth: 2, borderLeftStyle: "solid" }}
			/>
			<span
				className="lh-fx-corner-bracket top-1 right-1 rounded-tr-[4px]"
				style={{ borderTopWidth: 2, borderTopStyle: "solid", borderRightWidth: 2, borderRightStyle: "solid" }}
			/>
			<span
				className="lh-fx-corner-bracket bottom-1 left-1 rounded-bl-[4px]"
				style={{ borderBottomWidth: 2, borderBottomStyle: "solid", borderLeftWidth: 2, borderLeftStyle: "solid" }}
			/>
			<span
				className="lh-fx-corner-bracket right-1 bottom-1 rounded-br-[4px]"
				style={{ borderBottomWidth: 2, borderBottomStyle: "solid", borderRightWidth: 2, borderRightStyle: "solid" }}
			/>
		</div>
	);
}

/* ===== 23. Hold-to-Confirm Button (b2-cu-hold-confirm) ===== */
export type HoldConfirmButtonProps = Omit<
	ButtonHTMLAttributes<HTMLButtonElement>,
	"onClick" | "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart" | "onAnimationEnd" | "onAnimationIteration"
> & {
	onConfirm: () => void;
	holdMs?: number;
	active?: boolean;
	variant?: "danger" | "accent";
};

export const HoldConfirmButton = forwardRef<HTMLButtonElement, HoldConfirmButtonProps>(function HoldConfirmButton(
	{
		onConfirm,
		holdMs = 750,
		active,
		variant = "accent",
		type = "button",
		disabled = false,
		className = "",
		style,
		children,
		onPointerDown,
		onPointerUp,
		onPointerLeave,
		onPointerCancel,
		onKeyDown,
		onKeyUp,
		onBlur,
		...rest
	},
	ref,
) {
	const enabled = useUiEffect("b2-cu-hold-confirm");
	const reduced = useClientReducedMotion();
	const on = (active ?? enabled) && !reduced;
	const [confirmed, setConfirmed] = useState(false);

	const fillRef = useRef<HTMLSpanElement>(null);
	const rafRef = useRef<number | null>(null);
	const resetTimerRef = useRef<number | null>(null);
	const startTimeRef = useRef<number | null>(null);
	const firedRef = useRef(false);
	const onConfirmRef = useRef(onConfirm);

	useEffect(() => {
		onConfirmRef.current = onConfirm;
	}, [onConfirm]);

	const setFillScale = useCallback((scale: number, animate: boolean) => {
		const el = fillRef.current;
		if (!el) return;
		el.style.transition = animate ? "transform 0.18s cubic-bezier(0.32, 0.72, 0, 1)" : "none";
		el.style.transform = `scaleX(${scale})`;
	}, []);

	const stopLoop = useCallback(() => {
		if (rafRef.current !== null) {
			cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		}
		startTimeRef.current = null;
	}, []);

	const safeHoldMs = Math.max(200, holdMs);
	const blocked = disabled || rest["aria-disabled"] === true || rest["aria-disabled"] === "true";
	const blockedRef = useRef(blocked);

	useEffect(() => {
		blockedRef.current = blocked;
		if (!on || blocked) {
			stopLoop();
			if (!firedRef.current) {
				setFillScale(0, true);
			}
		}
	}, [on, blocked, stopLoop, setFillScale]);

	useEffect(() => {
		return () => {
			stopLoop();
			if (resetTimerRef.current !== null) {
				window.clearTimeout(resetTimerRef.current);
				resetTimerRef.current = null;
			}
		};
	}, [stopLoop]);

	const startHold = useCallback(() => {
		if (blocked || !on) return;
		stopLoop();
		if (resetTimerRef.current !== null) {
			window.clearTimeout(resetTimerRef.current);
			resetTimerRef.current = null;
		}
		firedRef.current = false;
		setConfirmed(false);
		setFillScale(0, false);
		startTimeRef.current = performance.now();
		const tick = (now: number) => {
			if (blockedRef.current) {
				stopLoop();
				if (!firedRef.current) {
					setFillScale(0, true);
				}
				return;
			}
			const elapsed = now - (startTimeRef.current ?? now);
			const next = clamp(elapsed / safeHoldMs, 0, 1);
			setFillScale(next, false);
			if (next >= 1) {
				stopLoop();
				if (!firedRef.current && !blockedRef.current) {
					firedRef.current = true;
					setConfirmed(true);
					onConfirmRef.current();
					if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
					resetTimerRef.current = window.setTimeout(() => {
						resetTimerRef.current = null;
						firedRef.current = false;
						setConfirmed(false);
						setFillScale(0, true);
					}, 1200);
				}
				return;
			}
			rafRef.current = requestAnimationFrame(tick);
		};
		rafRef.current = requestAnimationFrame(tick);
	}, [blocked, on, safeHoldMs, setFillScale, stopLoop]);

	const cancelHold = useCallback(() => {
		if (firedRef.current) return;
		stopLoop();
		setFillScale(0, true);
	}, [setFillScale, stopLoop]);

	const toneVar = variant === "danger" ? "var(--lh-error)" : "var(--lh-accent)";
	const doneVar = "var(--lh-success)";
	const activeTone = confirmed ? doneVar : toneVar;

	if (!on) {
		return (
			<button
				{...rest}
				ref={ref}
				type={type}
				disabled={disabled}
				onClick={blocked ? undefined : () => onConfirmRef.current()}
				onPointerDown={onPointerDown}
				onPointerUp={onPointerUp}
				onPointerLeave={onPointerLeave}
				onPointerCancel={onPointerCancel}
				onKeyDown={onKeyDown}
				onKeyUp={onKeyUp}
				onBlur={onBlur}
				className={`inline-flex cursor-pointer select-none items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 ${className}`}
				style={{
					backgroundColor: `color-mix(in oklab, ${toneVar} 14%, transparent)`,
					color: variant === "danger" ? `color-mix(in oklab, ${toneVar} 66%, var(--foreground))` : "var(--foreground)",
					borderWidth: 1,
					borderStyle: "solid",
					borderColor: `color-mix(in oklab, ${toneVar} 46%, var(--border))`,
					...style,
				}}
			>
				{children}
			</button>
		);
	}

	return (
		<button
			{...rest}
			ref={ref}
			type={type}
			disabled={disabled}
			onPointerDown={(e) => {
				if (e.button === 0 || e.pointerType !== "mouse") startHold();
				onPointerDown?.(e);
			}}
			onPointerUp={(e) => {
				cancelHold();
				onPointerUp?.(e);
			}}
			onPointerLeave={(e) => {
				cancelHold();
				onPointerLeave?.(e);
			}}
			onPointerCancel={(e) => {
				cancelHold();
				onPointerCancel?.(e);
			}}
			onKeyDown={(e) => {
				if ((e.key === " " || e.key === "Enter") && !e.repeat) {
					e.preventDefault();
					startHold();
				}
				onKeyDown?.(e);
			}}
			onKeyUp={(e) => {
				if (e.key === " " || e.key === "Enter") {
					cancelHold();
				}
				onKeyUp?.(e);
			}}
			onBlur={(e) => {
				cancelHold();
				onBlur?.(e);
			}}
			className={`relative inline-flex cursor-pointer select-none items-center justify-center gap-1.5 overflow-hidden rounded-lg px-3 py-1.5 text-xs font-semibold transition-transform active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 ${className}`}
			style={{
				backgroundColor: `color-mix(in oklab, ${activeTone} 14%, transparent)`,
				color: confirmed
					? "color-mix(in oklab, var(--lh-success) 54%, var(--foreground))"
					: variant === "danger"
					? "color-mix(in oklab, var(--lh-error) 66%, var(--foreground))"
					: "var(--foreground)",
				borderWidth: 1,
				borderStyle: "solid",
				borderColor: `color-mix(in oklab, ${activeTone} 55%, var(--border))`,
				...style,
			}}
		>
			<span
				ref={fillRef}
				aria-hidden="true"
				className="pointer-events-none absolute inset-0 origin-left"
				style={{
					transform: "scaleX(0)",
					backgroundColor: `color-mix(in oklab, ${activeTone} 28%, transparent)`,
				}}
			/>
			<span className="relative z-10 inline-flex items-center gap-1.5">
				{confirmed && <Check aria-hidden="true" className="size-3.5" />}
				{children}
			</span>
		</button>
	);
});

/* ===== 24. Reaction Pop (b2-au-reaction-pop) ===== */
interface ReactionPopItem {
	id: number;
	text: string;
	dx: number;
	colorVar: string;
}

const REACTION_POP_OFFSETS = [-42, 0, 42, -20, 22] as const;

export function ReactionPop({
	triggerKey,
	kind,
	active,
	className = "",
}: {
	triggerKey?: string | number | null;
	kind: "correct" | "wrong";
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("b2-au-reaction-pop");
	const reduced = useClientReducedMotion();
	const uiText = useUiText();
	const language = useUiLanguage();
	const isZh = language === "zh" || (!language && process.env.LH_RELEASE_PREFIX === "dsh-");
	const on = (active ?? enabled) && !reduced;

	const [pops, setPops] = useState<ReactionPopItem[]>([]);
	const lastTriggerRef = useRef<string | number | null | undefined>(undefined);
	const seqRef = useRef(0);
	const timersRef = useRef<Set<number>>(new Set());

	useEffect(() => {
		const timers = timersRef.current;
		return () => {
			for (const tid of timers) window.clearTimeout(tid);
			timers.clear();
		};
	}, []);

	useEffect(() => {
		if (!on) {
			lastTriggerRef.current = triggerKey;
			return;
		}
		if (triggerKey === undefined || triggerKey === null || triggerKey === "" || triggerKey === 0) {
			return;
		}
		if (triggerKey === lastTriggerRef.current) return;
		lastTriggerRef.current = triggerKey;

		const seq = ++seqRef.current;
		const labels = kind === "correct"
			? [uiText(isZh ? "✓ 漂亮" : "✓ Nice!"), "+1"]
			: [uiText(isZh ? "再核对" : "Check again"), uiText(isZh ? "差一点" : "Close!")];
		const colorVar = kind === "correct" ? "--lh-success" : "--lh-error";
		const batch: ReactionPopItem[] = labels.map((text, idx) => ({
			id: seq * 10 + idx,
			text,
			dx: REACTION_POP_OFFSETS[(seq + idx) % REACTION_POP_OFFSETS.length] ?? 0,
			colorVar,
		}));
		setPops((prev) => [...prev.slice(-4), ...batch]);
		const tid = window.setTimeout(() => {
			setPops((prev) => prev.filter((item) => !batch.some((b) => b.id === item.id)));
			timersRef.current.delete(tid);
		}, 1250);
		timersRef.current.add(tid);
	}, [on, triggerKey, kind, uiText, isZh]);

	if (!on || pops.length === 0) return null;

	return (
		<div
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`pointer-events-none absolute inset-0 z-40 overflow-visible ${className}`}
		>
			<AnimatePresence>
				{pops.map((item) => (
					<motion.span
						key={item.id}
						initial={{ opacity: 0, y: 12, x: item.dx, scale: 0.72 }}
						animate={{ opacity: 1, y: -48, x: item.dx, scale: 1.04 }}
						exit={{ opacity: 0, y: -80, scale: 0.9 }}
						transition={{ duration: 0.92, ease: [0.22, 1, 0.36, 1] }}
						className="font-ui absolute bottom-[40%] left-1/2 -translate-x-1/2 rounded-full bg-card px-2.5 py-0.5 text-[11px] font-semibold shadow-md"
						style={{
							color: `color-mix(in oklab, var(${item.colorVar}) 54%, var(--foreground))`,
							borderWidth: 1,
							borderStyle: "solid",
							borderColor: `color-mix(in oklab, var(${item.colorVar}) 55%, var(--border))`,
						}}
					>
						{item.text}
					</motion.span>
				))}
			</AnimatePresence>
		</div>
	);
}

/* ===== 25. Mesh Gradient Overlay (b2-ld-mesh-drift) ===== */
export function MeshGradientOverlay({
	active,
	className = "",
}: {
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("b2-ld-mesh-drift");
	const reduced = useClientReducedMotion();
	if (!(active ?? enabled) || reduced) return null;
	return (
		<div
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`lh-fx-mesh-layer pointer-events-none fixed inset-0 z-0 overflow-hidden ${className}`}
		/>
	);
}

/* ===== 26. Breathing Vignette Overlay (b2-ld-vignette-breath) ===== */
export function BreathingVignetteOverlay({
	active,
	className = "",
}: {
	active?: boolean;
	className?: string;
}) {
	const enabled = useUiEffect("b2-ld-vignette-breath");
	const reduced = useClientReducedMotion();
	if (!(active ?? enabled) || reduced) return null;
	return (
		<div
			aria-hidden="true"
			data-lh-decorative-fx=""
			className={`lh-fx-vignette pointer-events-none fixed inset-0 z-[1] ${className}`}
		/>
	);
}
