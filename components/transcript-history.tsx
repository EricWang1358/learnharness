"use client";

import { Component, createContext, memo, startTransition, type ContextType, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { kbdEventForAction } from "@/src/core";

type Props = {
	children?: ReactNode[];
	count?: number;
	renderItem?: (index: number) => ReactNode;
	column: RefObject<HTMLDivElement | null>;
	scroll: RefObject<StickToBottomContext | null>;
	/** Never postpone a row from the current learner turn. */
	historyEnd: number;
	/** Optional part counts per child message so oversized single-prompt
	 *  courses defer earlier giant assistant groups on initial open. */
	partCounts?: readonly number[];
	getPartCount?: (index: number) => number;
	getRowKey?: (index: number) => string | number;
	initialWindowedRow?: (index: number) => boolean;
	loadEarlierLabel?: string;
};
type Anchor = {
	positions: { row: Element; top: number }[];
	focusParent?: HTMLElement;
	before?: Element | null;
} | null;

const TAIL = 8;
const BATCH = 6;
const PART_TAIL = 12;
const PART_THRESHOLD = 16;
export const PART_WINDOW_THRESHOLD = 14;
const DEFAULT_PART_TAIL = PART_WINDOW_THRESHOLD - 4;
const PART_GROUP_SIZE = 6;

const SettledPartGroup = memo(function SettledPartGroup({ children }: { children: ReactNode }) {
	return <div data-settled-part-group="" className="flex min-w-0 flex-col gap-2 empty:hidden">{children}</div>;
});

/** Absolute ranges keep existing parts under the same React parent across
 * prepends, including a partial group at a snapped reasoning boundary. */
export function groupSettledParts(nodes: ReactNode[], start: number, tailStart: number) {
	const result: ReactNode[] = [];
	let offset = 0;
	while (start + offset < tailStart && offset < nodes.length) {
		const group = Math.floor((start + offset) / PART_GROUP_SIZE);
		const end = Math.min(tailStart, (group + 1) * PART_GROUP_SIZE) - start;
		result.push(<SettledPartGroup key={`group-${group}`}>{nodes.slice(offset, end)}</SettledPartGroup>);
		offset = end;
	}
	return result.concat(nodes.slice(offset));
}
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
	handoff: (anchor: Anchor, ownerNode?: Element | null, preMutation?: boolean) => boolean;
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

/** A boundary owns at most one observation and one queued prepend. A ref
 * change invalidates both, including IO callbacks already in the event queue. */
class Boundary {
	node: HTMLDivElement | null = null;
	private observed: HTMLDivElement | null = null;
	private parent: HTMLElement | null = null;
	private observer: IntersectionObserver | null = null;
	private frame = 0;
	private listening = false;
	private scroll?: Props["scroll"];

	constructor(private reveal: () => void, private prepend: () => void) {}

	ref = (node: HTMLDivElement | null) => {
		this.stopObservation();
		this.node = node;
		if (node) {
			this.parent = node.parentElement;
			// StrictMode may replay the ref without another parent layout pass.
			if (this.scroll) this.sync(this.scroll, false);
		}
	};

	private stopObservation() {
		if (this.frame) cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.observer?.disconnect();
		this.observer = null;
		this.observed = null;
	}

	dispose() {
		this.scroll = undefined;
		this.stopObservation();
		if (!this.listening) return;
		this.listening = false;
		window.removeEventListener("hashchange", this.reveal, true);
		window.removeEventListener(kbdEventForAction("find"), this.reveal, true);
	}

	sync(scroll: Props["scroll"], changed: boolean, listenWithoutNode = false) {
		const node = this.node;
		if (!node && !listenWithoutNode) return this.dispose();
		this.scroll = scroll;
		if (!this.listening) {
			this.listening = true;
			window.addEventListener("hashchange", this.reveal, true);
			window.addEventListener(kbdEventForAction("find"), this.reveal, true);
		}
		if (!node || node.hidden) return this.stopObservation();
		if (!changed && (this.observed === node || this.frame)) return;
		this.stopObservation();
		if (typeof IntersectionObserver !== "function") return;
		// Let initial paint and the stick-to-bottom measurement land first.
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			if (node !== this.node || !node.isConnected || node.hidden) return;
			const observer = new IntersectionObserver(entries => {
				if (this.observer === observer && entries.some(entry => entry.isIntersecting)) this.load();
			}, { root: scroll.current?.scrollRef.current ?? null, rootMargin: "500px 0px 0px 0px" });
			this.observer = observer;
			this.observed = node;
			observer.observe(node);
		});
	}

	load = () => {
		const node = this.node;
		if (!node || node.hidden) return;
		this.stopObservation();
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			if (this.node === node && node.isConnected && !node.hidden) startTransition(this.prepend);
		});
	};

	snapshot({ scroll, column }: Pick<Props, "scroll" | "column">): Anchor {
		const node = this.node;
		const parent = node?.parentElement ?? this.parent ?? column.current;
		if (!parent) return null;
		const anchor: NonNullable<Anchor> = { positions: [] };
		if (node?.ownerDocument.activeElement && node.contains(node.ownerDocument.activeElement)) {
			anchor.focusParent = parent;
			anchor.before = node.previousElementSibling;
		}
		if (scroll.current && !scroll.current.state.isAtBottom) {
			// A shrink may remove the leading row; keep a surviving tail fallback.
			const first = node ? node.nextElementSibling : parent.firstElementChild;
			// A partial group may grow at its head. Its old first child, not
			// the wrapper's moving edge, identifies the surviving passage.
			const passage = first?.hasAttribute("data-settled-part-group") ? first.firstElementChild : first;
			for (const row of new Set([passage, parent.lastElementChild])) {
				if (row && row !== node) anchor.positions.push({ row, top: row.getBoundingClientRect().top });
			}
		}
		return anchor;
	}

	restore({ scroll, column }: Pick<Props, "scroll" | "column">, anchor?: Anchor) {
		const context = scroll.current;
		const position = anchor?.positions.find(({ row }) => row.isConnected);
		if (context && position) {
			context.state.scrollTop += position.row.getBoundingClientRect().top - position.top;
		} else if (context) {
			pinTranscriptTail(context, column.current);
		}
		if (anchor?.focusParent && (!this.node || this.node.hidden)) {
			const target = (this.node?.nextElementSibling ?? anchor.before?.nextElementSibling ?? anchor.focusParent.firstElementChild) as HTMLElement | null;
			if (!target?.isConnected) return;
			if (!target.hasAttribute("tabindex") && target.tabIndex < 0) target.tabIndex = -1;
			target.focus({ preventScroll: true });
		}
	}
}

function leadingPartCount(props: Props, index: number): number | undefined {
	if (props.partCounts) return props.partCounts[index];
	return props.getPartCount?.(index);
}

function leadingKey(props: Props, index: number): string | number | null | undefined {
	if (props.getRowKey) return props.getRowKey(index);
	const child = props.children?.[index];
	return child && typeof child === "object" && "key" in child ? (child as { key: string | number | null }).key : undefined;
}

const buttonClass = "cursor-pointer rounded-full border border-border/70 px-3 py-1 font-ui text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";
const rowCount = (props: Props) => props.count ?? props.children?.length ?? 0;

function openingHistory(props: Props) {
	const count = rowCount(props);
	// Only an opening or regrowth needs the whole distribution. Streaming
	// renders read a single count without combining the two view segments.
	const { getPartCount } = props;
	const counts = props.partCounts ?? (getPartCount && Array.from({ length: count }, (_, i) => getPartCount(i)));
	const start = computeHistoryStart(count, props.historyEnd, counts);
	return {
		count, start, revealAll: false,
		suppressButton: start > 0 && (counts?.[start] ?? 0) > PART_WINDOW_THRESHOLD
			&& !!props.initialWindowedRow?.(start),
	};
}

type HistoryState = ReturnType<typeof openingHistory>;

/** Keep the mounted prefix stable on append. Reopen a truncated window
 * from its new size, but never undo a user's explicit Find/hash reveal. */
export class TranscriptHistory extends Component<Props, HistoryState, Anchor> {
	state = openingHistory(this.props);

	static getDerivedStateFromProps(props: Props, state: HistoryState) {
		const count = rowCount(props);
		if (state.revealAll) return null;
		if (state.count <= 1 && count > 1) return openingHistory(props);
		const cap = props.getPartCount || props.partCounts?.length === count
			? (props.historyEnd > 0 ? Math.min(props.historyEnd, count - 1) : count - 1)
			: Math.min(props.historyEnd, count - TAIL);
		const start = Math.max(0, Math.min(state.start, cap));
		// Visibility is reconciled in the layout phase. Toggling the outer
		// button in the same commit as an inner prepend would anchor it twice.
		const suppressButton = state.suppressButton && start > 0;
		if (count === state.count && start === state.start && suppressButton === state.suppressButton) return null;
		return { count, start, suppressButton };
	}

	private reveal = () => {
		flushSync(() => this.setState({ start: 0, revealAll: true }));
	};
	private boundary = new Boundary(this.reveal, () => {
		this.setState(prev => ({ start: Math.max(0, prev.start - BATCH) }));
	});

	// Resolve the actual leading owner before paint. SSR predicts the owner,
	// but a snapped reasoning block may already have revealed all its parts.
	private refresh = () => {
		const node = this.boundary.node;
		if (!node) { this.leadingRow = null; return; }
		const selector = '[data-testid="transcript-part-sentinel"]';
		let row = node.nextElementSibling;
		while (row && !row.hasAttribute("data-transcript-row") && !row.matches(selector) && !row.querySelector(selector)) {
			row = row.nextElementSibling;
		}
		const pending = !!(row?.matches(selector) || row?.querySelector(selector));
		if (pending || !this.state.suppressButton) this.pendingHandoffAnchor = null;
		const replaced = this.leadingRow !== row;
		this.leadingRow = row;
		if (replaced || node.hidden !== pending) {
			node.hidden = pending;
			this.boundary.sync(this.props.scroll, true);
		}
		if (pending !== this.state.suppressButton) this.setState({ suppressButton: pending });
	};
	private handoff = (anchor: Anchor, ownerNode?: Element | null, preMutation = false): boolean => {
		if (!this.state.start || !this.state.suppressButton) return false;
		if (ownerNode && this.leadingRow && this.leadingRow !== ownerNode && !this.leadingRow.contains(ownerNode)) return false;
		const positions: { row: Element; top: number }[] = [];
		// Only sample outside-owner siblings pre-mutation (e.g. componentWillUnmount);
		// in componentDidUpdate the DOM has already shifted so reuse anchor.positions.
		if (preMutation) {
			const scroll = this.props.scroll.current;
			if (scroll && !scroll.state.isAtBottom) {
				const parent = this.boundary.node?.parentElement ?? this.props.column.current;
				const nextOutside = this.leadingRow?.nextElementSibling ?? null;
				const tailOutside = parent?.lastElementChild ?? null;
				for (const row of new Set([nextOutside, tailOutside])) {
					if (!row || row === this.boundary.node || row === this.leadingRow) continue;
					if (ownerNode && (row === ownerNode || row.contains(ownerNode))) continue;
					positions.push({ row, top: row.getBoundingClientRect().top });
				}
			}
		}
		if (anchor?.positions.length) {
			for (const pos of anchor.positions) {
				if (!positions.some(p => p.row === pos.row)) positions.push(pos);
			}
		}
		if (!positions.length) return false;
		this.pendingHandoffAnchor = {
			positions,
			...(anchor?.focusParent ? { focusParent: anchor.focusParent, before: anchor.before } : {}),
		};
		return true;
	};
	private coordinator = { refresh: this.refresh, handoff: this.handoff, revealAll: false };
	private leadingRow: Element | null = null;
	private pendingHandoffAnchor: Anchor = null;
	private committedLeadingKey: string | number | null | undefined = undefined;
	private committedLeadingPartCount: number | undefined = undefined;
	private committedLeadingWindowed: boolean | undefined = undefined;
	private revealed = { refresh: this.refresh, handoff: () => false, revealAll: true };

	private recordLeading() {
		if (this.state.start <= 0) {
			this.committedLeadingKey = undefined;
			this.committedLeadingPartCount = undefined;
			this.committedLeadingWindowed = undefined;
			return;
		}
		this.committedLeadingKey = leadingKey(this.props, this.state.start);
		this.committedLeadingPartCount = leadingPartCount(this.props, this.state.start);
		this.committedLeadingWindowed = this.props.initialWindowedRow?.(this.state.start);
	}

	componentDidMount() {
		if (window.location.hash) { this.setState({ start: 0, revealAll: true }); return; }
		this.recordLeading();
		this.refresh();
		// Even a single-row transcript owns navigation: new rows may mount
		// after Find/hash has already dispatched its event.
		this.boundary.sync(this.props.scroll, false, true);
	}

	getSnapshotBeforeUpdate(prevProps: Props, previous: HistoryState): Anchor {
		if (previous.suppressButton && !this.state.suppressButton && this.pendingHandoffAnchor) return this.pendingHandoffAnchor;
		const structuralChange =
			previous.start !== this.state.start ||
			previous.suppressButton !== this.state.suppressButton ||
			previous.count !== this.state.count ||
			rowCount(prevProps) !== rowCount(this.props);
		if (!structuralChange) {
			if (!this.state.suppressButton || this.props.scroll.current?.state.isAtBottom) return null;
			const leadingChanged =
				this.committedLeadingKey !== leadingKey(this.props, this.state.start) ||
				this.committedLeadingPartCount !== leadingPartCount(this.props, this.state.start) ||
				this.committedLeadingWindowed !== this.props.initialWindowedRow?.(this.state.start);
			if (!leadingChanged) return null;
		}
		return this.boundary.snapshot(this.props);
	}

	componentDidUpdate(_: Props, previous: HistoryState, anchor?: Anchor) {
		const changed = previous.start !== this.state.start || previous.suppressButton !== this.state.suppressButton;
		if (changed) this.pendingHandoffAnchor = null;
		// A replaced inner owner cannot compensate its own removal. Carry the
		// pre-removal position through the synchronous outer-button commit.
		// A surviving owner already adjusted scrollTop in its layout phase.
		const replaced = !changed && this.state.suppressButton && anchor?.positions[0]?.row.isConnected === false;
		this.recordLeading();
		if (this.state.start > 0) this.refresh();
		else {
			this.leadingRow = null;
			this.pendingHandoffAnchor = null;
		}
		if (replaced && this.boundary.node && !this.boundary.node.hidden && !this.pendingHandoffAnchor) {
			this.pendingHandoffAnchor = anchor ?? null;
		}
		this.boundary.sync(this.props.scroll, changed, !this.state.revealAll);
		if (changed) this.boundary.restore(this.props, anchor);
	}

	componentWillUnmount() { this.leadingRow = null; this.pendingHandoffAnchor = null; this.boundary.dispose(); }

	render() {
		const { children, renderItem, loadEarlierLabel } = this.props;
		const { start, revealAll, suppressButton } = this.state;
		const rows = renderItem
			? Array.from({ length: rowCount(this.props) - start }, (_, index) => renderItem(start + index))
			: start ? children?.slice(start) : children;
		return (
			<TranscriptHistoryCoordinatorContext.Provider value={revealAll ? this.revealed : this.coordinator}>
				{start > 0 && (suppressButton ? <div ref={this.boundary.ref} hidden /> :
				<div ref={this.boundary.ref} data-testid="transcript-history-sentinel" className="py-1 text-center">
					<button type="button" onClick={this.boundary.load} className={buttonClass}>
						{loadEarlierLabel ?? "加载更早对话"}
					</button>
				</div>)}
				{rows}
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
	children: (startIndex: number, initialPartStart: number) => ReactNode;
};

function openingParts(props: PartWindowProps) {
	const { totalParts, initialTail = DEFAULT_PART_TAIL, enabled, snapStart } = props;
	const start = computePartWindowStart(totalParts, initialTail, enabled, snapStart);
	return { start, initialPartStart: start, totalParts, enabled, initialTail, revealedByNavigation: false };
}
type PartState = ReturnType<typeof openingParts>;

/** Tail-first progressive window inside oversized restored assistant groups. */
export class TranscriptPartWindow extends Component<PartWindowProps, PartState, Anchor> {
	static contextType = TranscriptHistoryCoordinatorContext;
	declare context: ContextType<typeof TranscriptHistoryCoordinatorContext>;
	state = openingParts(this.props);
	private committedStart = this.state.start;

	static getDerivedStateFromProps(props: PartWindowProps, state: PartState) {
		if (state.revealedByNavigation) return null;
		const { totalParts, enabled, initialTail = DEFAULT_PART_TAIL, snapStart } = props;
		if (enabled !== state.enabled || initialTail !== state.initialTail ||
			(state.totalParts <= initialTail + 4 && totalParts > initialTail + 4)) return openingParts(props);
		if (totalParts === state.totalParts) {
			if (state.start > 0 && snapStart) {
				const snapped = Math.max(0, Math.min(state.start, snapStart(state.start)));
				if (snapped < state.start) {
					return { start: snapped, initialPartStart: Math.min(state.initialPartStart, snapped) };
				}
			}
			return null;
		}
		if (totalParts > state.totalParts) {
			if (state.start > 0 && snapStart) {
				const snapped = Math.max(0, Math.min(state.start, snapStart(state.start)));
				if (snapped < state.start) {
					return { totalParts, start: snapped, initialPartStart: Math.min(state.initialPartStart, snapped) };
				}
			}
			return { totalParts };
		}
		const opening = openingParts(props);
		let nextStart = Math.min(state.start, opening.start);
		if (nextStart > 0 && snapStart) {
			nextStart = Math.max(0, Math.min(nextStart, snapStart(nextStart)));
		}
		return { ...opening, start: nextStart, initialPartStart: Math.min(state.initialPartStart, nextStart) };
	}

	private get from() { return this.context?.revealAll ? 0 : this.state.start; }
	private reveal = () => { flushSync(() => this.setState({ start: 0, revealedByNavigation: true })); };
	private boundary = new Boundary(this.reveal, () => {
		this.setState((prev, props) => {
			const raw = Math.max(0, prev.start - Math.max(1, props.batch ?? 12));
			return { start: raw === 0 ? 0 : Math.max(0, Math.min(raw, props.snapStart?.(raw) ?? raw)) };
		});
	});

	componentDidMount() {
		this.committedStart = this.from;
		if (window.location.hash) { this.setState({ start: 0, revealedByNavigation: true }); return; }
		if (!this.from) return;
		this.context?.refresh();
		this.boundary.sync(this.props.scroll, false);
	}

	getSnapshotBeforeUpdate(): Anchor {
		return this.committedStart !== this.from ? this.boundary.snapshot(this.props) : null;
	}

	componentDidUpdate(_: PartWindowProps, previous: PartState, anchor?: Anchor) {
		const changed = this.committedStart !== this.from;
		const ownerNode = this.boundary.node;
		this.committedStart = this.from;
		const handedOff = changed && this.from === 0 && !!anchor &&
			!!this.context?.handoff({ positions: anchor.positions }, ownerNode, false);
		if (changed || previous.enabled !== this.state.enabled) this.context?.refresh();
		this.boundary.sync(this.props.scroll, changed);
		if (changed) {
			if (handedOff) {
				if (anchor?.focusParent) {
					this.boundary.restore(this.props, { positions: [], focusParent: anchor.focusParent, before: anchor.before });
				}
			} else {
				this.boundary.restore(this.props, anchor);
			}
		}
	}

	componentWillUnmount() {
		if (this.from > 0 && this.context && this.boundary.node) {
			this.context.handoff(this.boundary.snapshot(this.props), this.boundary.node, true);
		}
		this.boundary.dispose();
	}

	render() {
		const { children, loadEarlierLabel } = this.props;
		const from = this.from;
		return (
			<>
				{from > 0 && <div ref={this.boundary.ref} data-testid="transcript-part-sentinel" className="flex justify-center py-1">
					<button type="button" onClick={this.boundary.load} className={buttonClass}>
						{loadEarlierLabel ?? "加载更早内容"}
					</button>
				</div>}
				{children(from, this.state.initialPartStart)}
			</>
		);
	}
}
