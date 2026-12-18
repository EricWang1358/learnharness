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

/** Markdown, tools and disclosures are expensive to mount, even under
 * content-visibility. Mount the visible tail first. Keep the exact same
 * keyed elements in place as older rows arrive, without rerendering Chat.
 * A snapshot before React mutates the DOM also protects a user who has
 * already scrolled up or followed a passage link. */
export class TranscriptHistory extends Component<Props, State, Anchor> {
	state = { start: Math.max(0, Math.min(this.props.historyEnd, this.props.children.length - 8)) };
	private frame = 0;

	private fill = () => {
		if (this.state.start <= 0 || this.frame) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			startTransition(() => this.setState(prev => ({ start: Math.max(0, prev.start - 6) })));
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
		this.fill();
	}

	getSnapshotBeforeUpdate(_: Props, previous: State): Anchor {
		if (previous.start <= this.state.start) return null;
		const row = this.props.column.current?.firstElementChild;
		return row ? { row, top: row.getBoundingClientRect().top } : null;
	}

	componentDidUpdate(_: Props, previous: State, anchor?: Anchor) {
		if (previous.start === this.state.start) return;
		const view = this.props.scroll.current?.scrollRef.current;
		if (view && anchor?.row.isConnected) {
			// Account for any automatic anchoring already done by the browser.
			view.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
		}
		this.fill();
	}

	componentWillUnmount() {
		if (this.frame) cancelAnimationFrame(this.frame);
		window.removeEventListener("hashchange", this.reveal, true);
		window.removeEventListener(kbdEventForAction("find"), this.reveal, true);
	}

	render() {
		const { historyEnd, children } = this.props;
		const from = Math.min(this.state.start, historyEnd, children.length - 8);
		return from > 0 ? children.slice(from) : children;
	}
}
