"use client";

import { Component, createContext, startTransition, type ContextType, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { kbdEventForAction } from "@/src/core";

type Props = {
	children: ReactNode[];
	column: RefObject<HTMLDivElement | null>;
	scroll: RefObject<StickToBottomContext | null>;
	/** Never postpone a row from the current learner turn. */
	historyEnd: number;
	/** Optional part counts per child message so oversized single-prompt
	 *  courses defer earlier giant assistant groups on initial open. */
	partCounts?: readonly number[];
	initialWindowedRow?: (index: number) => boolean;
	loadEarlierLabel?: string;
};
type State = { start: number };
type Anchor = { row: Element; top: number } | null;
const TAIL = 8;
const BATCH = 6;
const PART_TAIL = 12;
const PART_THRESHOLD = 16;
export const PART_WINDOW_THRESHOLD = 14;
const DEFAULT_PART_TAIL = PART_WINDOW_THRESHOLD - 4;
const lastPinMargin = new WeakMap<HTMLDivElement, string>();

/** Pure initial window calculation shared by TranscriptHistory and tests. */
export function computeHistoryStart(
	childCount: number,
	historyEnd: number,
	partCounts?: readonly number[],
): number {
	if (childCount <= 1) return 0;
	if (partCounts && partCounts.length === childCount) {
		let totalParts = 0;
		for (let i = 0; i < childCount; i++) totalParts += partCounts[i] ?? 0;
		if (childCount <= TAIL + BATCH && totalParts <= PART_THRESHOLD) return 0;
		if (totalParts > PART_THRESHOLD) {
			let covered = 0;
			let start = childCount;
			while (start > 0 && covered < PART_TAIL) {
				start--;
				covered += partCounts[start] ?? 0;
			}
			const cap = historyEnd > 0 ? Math.min(historyEnd, childCount - 1) : childCount - 1;
			return Math.max(0, Math.min(cap, start));
		}
	}
	return childCount <= TAIL + BATCH ? 0 : Math.max(0, Math.min(historyEnd, childCount - TAIL));
}

// reasoningGroups skips step boundaries without marking them as continuations.
export function snapReasoningStart(index: number, parts: readonly { type: string }[], traces?: ReadonlyMap<number, object | null>) {
	if (!traces) return index;
	let cur = index;
	while (parts[cur]?.type === "step-start") cur++;
	if (traces.get(cur) !== null) return index;
	while (cur > 0 && (traces.get(cur) === null || parts[cur]?.type === "step-start")) cur--;
	return cur;
}

const TranscriptHistoryCoordinatorContext = createContext<{
	refresh: () => void;
	revealAll: boolean;
} | null>(null);

/** Pure initial part-window calculation shared by TranscriptPartWindow and tests. */
export function computePartWindowStart(
	totalParts: number,
	initialTail = DEFAULT_PART_TAIL,
	enabled = true,
	snapStart?: (index: number) => number,
): number {
	if (!enabled || totalParts <= initialTail + 4) return 0;
	const raw = Math.max(0, totalParts - initialTail);
	return Math.max(0, Math.min(raw, snapStart ? snapStart(raw) : raw));
}

/** Scroll heights are rounded to CSS pixels and scrollTop to device
 * pixels. Align the bottom of the entire content, including the dock, to
 * the library's one-pixel inset. A row's top isn't stable while its editor
 * is growing. Opposing margins leave the scroll range and dock unmoved. */
export function pinTranscriptTail(
	{ state, scrollRef, contentRef }: Pick<StickToBottomContext, "state" | "scrollRef" | "contentRef">,
	column: HTMLDivElement | null,
) {
	const viewport = scrollRef.current;
	const content = contentRef.current;
	// scrollToBottom explicitly relocks even when escapedFromLock is stale.
	if (!viewport || !content || !column || !state.isAtBottom || window.location.hash) return;
	if (state.animation && state.animation.behavior !== "instant") return;
	const target = state.calculatedTargetScrollTop;
	if (state.scrollTop !== target) state.scrollTop = target;
	if (!target) {
		if (lastPinMargin.has(column) || column.style.marginBlock !== "") {
			column.style.removeProperty("margin-block");
			lastPinMargin.delete(column);
		}
		return;
	}
	const delta = viewport.getBoundingClientRect().bottom + 1 - content.getBoundingClientRect().bottom;
	if (Math.abs(delta) > 2) return;
	if (Math.abs(delta) < 0.01) {
		if (lastPinMargin.has(column) || column.style.marginBlock !== "") {
			column.style.removeProperty("margin-block");
			lastPinMargin.delete(column);
		}
		return;
	}
	// Chromium lays out in 1/64 screen pixels. Round away from zero by
	// less than one such unit so CSS doesn't truncate the correction.
	const units = window.devicePixelRatio * 64;
	const offset = (Math.round(delta * units) + Math.sign(delta) * 0.25) / units;
	const nextMargin = `${offset}px ${-offset}px`;
	if (lastPinMargin.get(column) === nextMargin) return;
	column.style.marginBlock = nextMargin;
	lastPinMargin.set(column, nextMargin);
}

/** Markdown, tools and disclosures are expensive to mount, even under
 * content-visibility. Mount only the visible tail on open, and prepend
 * earlier rows on demand when scrolling up (or via Find / hash link).
 * A snapshot before React mutates the DOM protects scrollTop stability. */
type HistoryState = State & { revealAll?: boolean; suppressButton?: boolean };
export class TranscriptHistory extends Component<Props, HistoryState, Anchor> {
	private initialStart = computeHistoryStart(this.props.children.length, this.props.historyEnd, this.props.partCounts);
	state: HistoryState = {
		start: this.initialStart,
		suppressButton: this.initialStart > 0 && (this.props.partCounts?.[this.initialStart] ?? 0) > PART_WINDOW_THRESHOLD
			&& !!this.props.initialWindowedRow?.(this.initialStart),
	};
	private frame = 0;
	private observer: IntersectionObserver | null = null;
	private sentinel: HTMLDivElement | null = null;
	private listening = false;

	private setSentinel = (el: HTMLDivElement | null) => {
		this.sentinel = el;
	};

	private disconnectObserver() {
		this.observer?.disconnect();
		this.observer = null;
	}

	// Only the leading row owns the prepend boundary. Refresh in the layout
	// phase, before measuring the part window's post-prepend anchor.
	private refresh = () => {
		const sentinel = this.sentinel;
		if (!sentinel) return;
		let row = sentinel.nextElementSibling;
		while (row && !row.hasAttribute("data-transcript-row")) {
			if (row.querySelector('[data-testid="transcript-part-sentinel"]')) break;
			row = row.nextElementSibling;
		}
		const pending = !!row?.querySelector('[data-testid="transcript-part-sentinel"]');
		// The server emits only a hidden anchor while the first row owns the button.
		// Reconcile with the real DOM (a snapped reasoning group may start at 0).
		if (this.state.suppressButton && !pending) {
			this.setState({ suppressButton: false });
			return;
		}
		if (sentinel.hidden === pending) return;
		sentinel.hidden = pending;
		this.disconnectObserver();
		if (this.frame) cancelAnimationFrame(this.frame);
		this.frame = 0;
		if (!pending) this.scheduleObservation();
	};

	private coordinator = { refresh: this.refresh, revealAll: false };
	private revealed = { refresh: this.refresh, revealAll: true };

	private scheduleObservation() {
		if (this.frame || this.sentinel?.hidden) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.observeSentinel();
		});
	}

	private observeSentinel() {
		this.disconnectObserver();
		if (this.state.start <= 0 || !this.sentinel || this.sentinel.hidden || typeof IntersectionObserver !== "function") return;
		const root = this.props.scroll.current?.scrollRef.current ?? null;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) this.loadMore();
			},
			{ root, rootMargin: "500px 0px 0px 0px" },
		);
		observer.observe(this.sentinel);
		this.observer = observer;
	}

	private loadMore = () => {
		if (this.state.start <= 0 || this.frame || this.sentinel?.hidden) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			if (this.sentinel?.hidden) return;
			startTransition(() => this.setState((prev) => ({ start: Math.max(0, prev.start - BATCH) })));
		});
	};

	private reveal = () => {
		if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
		this.disconnectObserver();
		if (this.state.start > 0) flushSync(() => this.setState({ start: 0, revealAll: true }));
	};

	private removeListeners() {
		if (!this.listening) return;
		this.listening = false;
		window.removeEventListener("hashchange", this.reveal, true);
		window.removeEventListener(kbdEventForAction("find"), this.reveal, true);
	}

	componentDidMount() {
		if (this.state.start <= 0) return;
		this.refresh();
		if (window.location.hash) { this.setState({ start: 0 }); return; }
		this.listening = true;
		window.addEventListener("hashchange", this.reveal, true);
		window.addEventListener(kbdEventForAction("find"), this.reveal, true);
		// Let the first paint and the initial stick-to-bottom measurement land.
		this.scheduleObservation();
	}

	getSnapshotBeforeUpdate(_: Props, previous: HistoryState): Anchor {
		if (previous.start <= this.state.start && previous.suppressButton === this.state.suppressButton) return null;
		const state = this.props.scroll.current?.state;
		if (state?.isAtBottom) return null;
		const col = this.props.column.current;
		const row = this.sentinel && this.sentinel.parentElement === col
			? this.sentinel.nextElementSibling
			: col?.firstElementChild;
		return row ? { row, top: row.getBoundingClientRect().top } : null;
	}

	componentDidUpdate(_: Props, previous: HistoryState, anchor?: Anchor) {
		if (this.state.suppressButton || previous.start !== this.state.start) this.refresh();
		if (previous.start === this.state.start && previous.suppressButton === this.state.suppressButton) return;
		const context = this.props.scroll.current;
		if (context && anchor?.row.isConnected) {
			context.state.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
		} else if (context) {
			pinTranscriptTail(context, this.props.column.current);
		}
		if (this.state.start <= 0) {
			this.disconnectObserver();
			this.removeListeners();
		} else if (previous.suppressButton && !this.state.suppressButton) {
			this.scheduleObservation();
		} else {
			this.observeSentinel();
		}
	}

	componentWillUnmount() {
		if (this.frame) cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.disconnectObserver();
		this.removeListeners();
	}

	render() {
		const { historyEnd, partCounts, children, loadEarlierLabel } = this.props;
		const cap = partCounts?.length === children.length
			? (historyEnd > 0 ? Math.min(historyEnd, children.length - 1) : children.length - 1)
			: Math.min(historyEnd, children.length - TAIL);
		const from = Math.max(0, Math.min(this.state.start, cap));
		return (
			<TranscriptHistoryCoordinatorContext.Provider value={this.state.revealAll ? this.revealed : this.coordinator}>
				{from > 0 && (this.state.suppressButton ? <div ref={this.setSentinel} hidden /> :
				<div ref={this.setSentinel} data-testid="transcript-history-sentinel" className="py-1 text-center">
					<button
						type="button"
						onClick={this.loadMore}
						className="cursor-pointer rounded-full border border-border/70 px-3 py-1 font-ui text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
					>
						{loadEarlierLabel ?? "加载更早对话"}
					</button>
				</div>)}
				{from > 0 ? children.slice(from) : children}
			</TranscriptHistoryCoordinatorContext.Provider>
		);
	}
}

type PartWindowProps = {
	totalParts: number;
	initialTail?: number;
	batch?: number;
	/** Snap backward to avoid splitting a grouped reasoning block. */
	snapStart?: (index: number) => number;
	column: RefObject<HTMLDivElement | null>;
	scroll: RefObject<StickToBottomContext | null>;
	enabled: boolean;
	loadEarlierLabel?: string;
	children: (startIndex: number) => ReactNode;
};

/** Tail-first progressive window inside oversized restored assistant groups.
 *  Mounts only the newest parts on open, then prepends older batches on
 *  scroll-up (or button click / Find / hash link) with scroll anchoring. */
export class TranscriptPartWindow extends Component<PartWindowProps, State, Anchor> {
	static contextType = TranscriptHistoryCoordinatorContext;
	declare context: ContextType<typeof TranscriptHistoryCoordinatorContext>;
	state = {
		start: computePartWindowStart(
			this.props.totalParts,
			this.props.initialTail ?? DEFAULT_PART_TAIL,
			this.props.enabled,
			this.props.snapStart,
		),
	};
	private frame = 0;
	private observer: IntersectionObserver | null = null;
	private sentinel: HTMLDivElement | null = null;
	private listening = false;

	private setSentinel = (el: HTMLDivElement | null) => {
		this.sentinel = el;
	};

	private disconnectObserver() {
		this.observer?.disconnect();
		this.observer = null;
	}

	private observeSentinel() {
		this.disconnectObserver();
		if (this.state.start <= 0 || !this.sentinel || typeof IntersectionObserver !== "function") return;
		const root = this.props.scroll.current?.scrollRef.current ?? null;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) this.loadMore();
			},
			{ root, rootMargin: "500px 0px 0px 0px" },
		);
		observer.observe(this.sentinel);
		this.observer = observer;
	}

	private loadMore = () => {
		if (this.state.start <= 0 || this.frame) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			const step = this.props.batch ?? 12;
			const snap = this.props.snapStart;
			startTransition(() => this.setState((prev) => {
				const raw = Math.max(0, prev.start - step);
				const next = raw === 0 ? 0 : Math.max(0, Math.min(raw, snap ? snap(raw) : raw));
				return { start: next >= prev.start ? Math.max(0, prev.start - 1) : next };
			}));
		});
	};

	private reveal = () => {
		if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
		this.disconnectObserver();
		if (this.state.start > 0) flushSync(() => this.setState({ start: 0 }));
	};

	private removeListeners() {
		if (!this.listening) return;
		this.listening = false;
		window.removeEventListener("hashchange", this.reveal, true);
		window.removeEventListener(kbdEventForAction("find"), this.reveal, true);
	}

	componentDidMount() {
		if (!this.props.enabled || this.state.start <= 0 || this.context?.revealAll) return;
		this.context?.refresh();
		if (window.location.hash) { this.setState({ start: 0 }); return; }
		this.listening = true;
		window.addEventListener("hashchange", this.reveal, true);
		window.addEventListener(kbdEventForAction("find"), this.reveal, true);
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.observeSentinel();
		});
	}

	getSnapshotBeforeUpdate(_: PartWindowProps, previous: State): Anchor {
		if (previous.start <= this.state.start) return null;
		const state = this.props.scroll.current?.state;
		if (state?.isAtBottom) return null;
		const row = this.sentinel?.nextElementSibling ?? this.props.column.current?.firstElementChild;
		return row ? { row, top: row.getBoundingClientRect().top } : null;
	}

	componentDidUpdate(_: PartWindowProps, previous: State, anchor?: Anchor) {
		if (previous.start === this.state.start) return;
		if (this.state.start === 0) this.context?.refresh();
		const context = this.props.scroll.current;
		if (context && anchor?.row.isConnected) {
			context.state.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
		} else if (context) {
			pinTranscriptTail(context, this.props.column.current);
		}
		if (this.state.start <= 0) {
			this.disconnectObserver();
			this.removeListeners();
		} else {
			this.observeSentinel();
		}
	}

	componentWillUnmount() {
		if (this.frame) cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.disconnectObserver();
		this.removeListeners();
	}

	render() {
		const { enabled, totalParts, initialTail = DEFAULT_PART_TAIL, children, loadEarlierLabel } = this.props;
		const from = this.context?.revealAll || !enabled || totalParts <= initialTail + 4 ? 0 : Math.max(0, Math.min(this.state.start, totalParts - 1));
		return (
			<>
				{from > 0 && <div ref={this.setSentinel} data-testid="transcript-part-sentinel" className="flex justify-center py-1">
					<button
						type="button"
						onClick={this.loadMore}
						className="cursor-pointer rounded-full border border-border/70 px-3 py-1 font-ui text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
					>
						{loadEarlierLabel ?? "加载更早内容"}
					</button>
				</div>}
				{children(from)}
			</>
		);
	}
}
