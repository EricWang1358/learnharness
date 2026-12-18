"use client";

import { Component, startTransition, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { kbdEventForAction } from "@/src/core";

type Props = {
	children: ReactNode[];
	column: RefObject<HTMLDivElement | null>;
	scroll: RefObject<StickToBottomContext | null>;
	/** Never postpone a row from the current learner turn. */
	historyEnd: number;
};
type State = { start: number };
type Anchor = { row: Element; top: number } | null;
const TAIL = 8;
const BATCH = 6;

/** Markdown, tools and disclosures are expensive to mount, even under
 * content-visibility. Mount the visible tail first. Keep the exact same
 * keyed elements in place as older rows arrive, without rerendering Chat.
 * A snapshot before React mutates the DOM also protects a user who has
 * already scrolled up or followed a passage link. */
export class TranscriptHistory extends Component<Props, State, Anchor> {
	// A single small prepend can interrupt the initial scroll when a question
	// dock is measured. Mount short lessons in one pass.
	state = { start: this.props.children.length <= TAIL + BATCH
		? 0 : Math.max(0, Math.min(this.props.historyEnd, this.props.children.length - TAIL)) };
	private frame = 0;

	private fill = () => {
		if (this.state.start <= 0 || this.frame) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			startTransition(() => this.setState(prev => ({ start: Math.max(0, prev.start - BATCH) })));
		});
	};

	private reveal = () => {
		if (this.state.start > 0) flushSync(() => this.setState({ start: 0 }));
	};

	componentDidMount() {
		if (!this.state.start) return;
		if (window.location.hash) { this.setState({ start: 0 }); return; }
		window.addEventListener("hashchange", this.reveal, true);
		window.addEventListener(kbdEventForAction("find"), this.reveal, true);
		// Let the first paint and the initial stick-to-bottom measurement land.
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.fill();
		});
	}

	getSnapshotBeforeUpdate(_: Props, previous: State): Anchor {
		if (previous.start <= this.state.start) return null;
		const state = this.props.scroll.current?.state;
		if (state?.isAtBottom && !state.escapedFromLock) return null;
		const row = this.props.column.current?.firstElementChild;
		return row ? { row, top: row.getBoundingClientRect().top } : null;
	}

	componentDidUpdate(_: Props, previous: State, anchor?: Anchor) {
		if (previous.start === this.state.start) return;
		const state = this.props.scroll.current?.state;
		// Use the library's setter so a prepend never looks like a reader's
		// scroll. Once they leave the bottom, keep the same row under the cursor.
		if (state?.isAtBottom && !state.escapedFromLock) {
			state.scrollTop = state.targetScrollTop;
		} else if (state && anchor?.row.isConnected) {
			state.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
		}
		this.fill();
	}

	componentWillUnmount() {
		if (this.frame) cancelAnimationFrame(this.frame);
		this.frame = 0;
		window.removeEventListener("hashchange", this.reveal, true);
		window.removeEventListener(kbdEventForAction("find"), this.reveal, true);
	}

	render() {
		const { historyEnd, children } = this.props;
		const from = Math.min(this.state.start, historyEnd, children.length - TAIL);
		return from > 0 ? children.slice(from) : children;
	}
}
