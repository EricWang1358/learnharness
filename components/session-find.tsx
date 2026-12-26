"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import { kbdEventForAction, stepSessionMatch } from "@/src/core";
import {
	sameSessionRange, sessionFindRanges, sessionRangeIdentity, type SessionRangeIdentity,
} from "@/components/session-find-dom";
import { scrollSessionTarget, type SessionScrollContext } from "@/components/session-navigation";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { hasLegacyInteractionForeground, isInteractionScopeEligible } from "./plugin-input-focus";
import { composingQuestionKey } from "./plugin-question-keys";
import { rightPanelOrigin } from "./right-panel-state";
import { shouldAnimateExit } from "./host-dialog";
import { Hint } from "@/components/ui/hint";
import { useUiText } from "./ui-language";

export const SESSION_FIND_HIGHLIGHT = "lh-session-find";
export const SESSION_FIND_ACTIVE_HIGHLIGHT = "lh-session-find-active";

const DECORATIVE_FX_ATTR = "data-lh-decorative-fx";
const DECORATIVE_FX_SELECTOR = `[${DECORATIVE_FX_ATTR}]`;

export const SESSION_FIND_OBSERVER_OPTIONS: MutationObserverInit = {
	subtree: true,
	childList: true,
	characterData: true,
	attributes: true,
	attributeFilter: ["hidden", "style", "class", "data-state", "aria-expanded", DECORATIVE_FX_ATTR],
};

function isStrictlyInsideDecorativeScope(node: Node | null, scope: Node): boolean {
	if (!node || node === scope) return false;
	const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
	if (!el || typeof el.closest !== "function") return false;
	const decorativeRoot = el.closest(DECORATIVE_FX_SELECTOR);
	return Boolean(decorativeRoot && decorativeRoot !== scope && scope.contains(decorativeRoot));
}

function touchesElementOutsideDecorativeScope(nodes: Iterable<Node>, scope: Node): boolean {
	for (const node of nodes) {
		if (node.nodeType !== 1) continue;
		const el = node as Element;
		if (el.hasAttribute(DECORATIVE_FX_ATTR)) return true;
		if (el.parentNode && !isStrictlyInsideDecorativeScope(el, scope)) return true;
	}
	return false;
}

/** Return false ONLY when every mutation record is safely confined inside an
 *  already-mounted `[data-lh-decorative-fx]` subtree strictly within `scope`. */
export function shouldRefreshSessionFind(records: readonly MutationRecord[], scope: Node): boolean {
	return records.some((record) => {
		if (record.target === scope) return true;
		if (record.type === "attributes") {
			if (record.attributeName === DECORATIVE_FX_ATTR) return true;
			if (record.target.nodeType !== 1) return true;
			return !isStrictlyInsideDecorativeScope(record.target, scope);
		}
		if (record.type === "characterData") {
			return !isStrictlyInsideDecorativeScope(record.target, scope);
		}
		if (record.type === "childList") {
			if (record.target.nodeType !== 1) return true;
			if (!isStrictlyInsideDecorativeScope(record.target, scope)) return true;
			if (touchesElementOutsideDecorativeScope(record.addedNodes, scope)) return true;
			if (touchesElementOutsideDecorativeScope(record.removedNodes, scope)) return true;
			return false;
		}
		return true;
	});
}

/** ::highlight() rules live OUTSIDE globals.css on purpose: the PostCSS/
 *  Tailwind v4 pipeline rejects the Custom Highlight pseudo-element as a
 *  parse error, which downed the whole stylesheet. A tiny <style> element,
 *  injected once on first client mount, ships them verbatim. */
const FIND_STYLE_ID = "lh-session-find-style";
export function injectFindStyles(): void {
	if (document.getElementById(FIND_STYLE_ID)) return;
	const style = document.createElement("style");
	style.id = FIND_STYLE_ID;
	style.textContent = `
::highlight(${SESSION_FIND_HIGHLIGHT}) { background-color: color-mix(in oklab, var(--primary) 25%, transparent); }
::highlight(${SESSION_FIND_ACTIVE_HIGHLIGHT}) { background-color: var(--primary); color: var(--primary-foreground); }`;
	document.head.appendChild(style);
}

export function clearSessionFindHighlights(): void {
	if (typeof CSS === "undefined") return;
	CSS.highlights?.delete(SESSION_FIND_HIGHLIGHT);
	CSS.highlights?.delete(SESSION_FIND_ACTIVE_HIGHLIGHT);
}

function publishHighlights(ranges: readonly Range[], index: number): void {
	if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
	// Avoid a huge argument spread when a short query matches many times.
	const all = new Highlight();
	for (const range of ranges) all.add(range);
	CSS.highlights.set(SESSION_FIND_HIGHLIGHT, all);
	const active = new Highlight();
	active.priority = 1;
	if (ranges[index]) active.add(ranges[index]!);
	CSS.highlights.set(SESSION_FIND_ACTIVE_HIGHLIGHT, active);
}

/** One-Esc law: a surfaced menu/dialog/cheat sheet outranks this non-modal
 * bar, regardless of where focus happened to be left. Closed Radix exits
 * must not block Find once they have stopped being a surfaced layer. */
export function sessionFindHasForegroundLayer(doc: Document, scope?: HTMLElement | null): boolean {
	return hasLegacyInteractionForeground(doc, scope);
}

/** Mounted for the lifetime of ONE Chat (which is keyed by chatId). Closing
 * keeps the query/reading position; changing sessions resets all local state.
 * The bar lives outside scopeRef, so it never finds its own query or count. */
export function SessionFind({ scopeRef, scrollContextRef }: {
	scopeRef: RefObject<HTMLDivElement | null>;
	scrollContextRef: RefObject<SessionScrollContext | null>;
}) {
	const uiText = useUiText();
	const controller = useOptionalInteractionLayers();
	const [open, setOpen] = useState(false);
	const [closing, setClosing] = useState(false);
	const [query, setQuery] = useState("");
	const [result, setResult] = useState({ index: -1, count: 0 });
	useEffect(injectFindStyles, []);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const previousFocus = useRef<HTMLElement | null>(null);
	const rangesRef = useRef<Range[]>([]);
	const indexRef = useRef(-1);
	const identityRef = useRef<SessionRangeIdentity | null>(null);
	const lastQueryRef = useRef<string | null>(null);
	const closeTimerRef = useRef<number | undefined>(undefined);

	useEffect(() => () => { window.clearTimeout(closeTimerRef.current); }, []);

	const close = useCallback(() => {
		clearSessionFindHighlights();
		window.clearTimeout(closeTimerRef.current);
		if (shouldAnimateExit()) {
			setClosing(true);
			closeTimerRef.current = window.setTimeout(() => {
				closeTimerRef.current = undefined;
				setClosing(false);
				setOpen(false);
			}, 115);
		} else {
			setClosing(false);
			setOpen(false);
		}
		if (isInteractionScopeEligible(previousFocus.current, controller)) previousFocus.current!.focus({ preventScroll: true });
	}, [controller]);

	useEffect(() => {
		const onFind = () => {
			if (!isInteractionScopeEligible(scopeRef.current, controller)) return;
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = undefined;
			const wasActive = open && !closing;
			if (!wasActive) previousFocus.current = document.activeElement as HTMLElement | null;
			setClosing(false);
			setOpen(true);
			// A second Mod+F focuses/selects the retained query, not a second bar.
			if (wasActive) { inputRef.current?.focus({ preventScroll: true }); inputRef.current?.select(); }
		};
		window.addEventListener(kbdEventForAction("find"), onFind);
		return () => window.removeEventListener(kbdEventForAction("find"), onFind);
	}, [open, closing, controller, scopeRef]);

	useEffect(() => {
		if (!open || closing || !isInteractionScopeEligible(scopeRef.current, controller)) return;
		inputRef.current?.focus({ preventScroll: true });
		inputRef.current?.select();
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || composingQuestionKey(event) || rightPanelOrigin(event.target) || controller?.isEscapeOwned(event) || !isInteractionScopeEligible(scopeRef.current, controller)) return;
			controller?.claimEscape(event);
			event.preventDefault();
			event.stopPropagation();
			close();
		};
		document.addEventListener("keydown", onEscape);
		return () => document.removeEventListener("keydown", onEscape);
	}, [open, closing, close, controller, scopeRef]);

	useEffect(() => {
		if (!open || closing || !scopeRef.current) return;
		const scope = scopeRef.current;
		let frame: number | null = null;
		const refresh = (selectFirst: boolean) => {
			const ranges = sessionFindRanges(scope, query);
			let index = selectFirst ? 0 : ranges.findIndex((range) => sameSessionRange(range, identityRef.current));
			if (index < 0) index = Math.max(0, Math.min(indexRef.current, ranges.length - 1));
			if (!ranges.length) index = -1;
			rangesRef.current = ranges;
			indexRef.current = index;
			identityRef.current = ranges[index] ? sessionRangeIdentity(ranges[index]!) : null;
			setResult((old) => old.index === index && old.count === ranges.length ? old : { index, count: ranges.length });
			publishHighlights(ranges, index);
			if (selectFirst && ranges[index]) scrollSessionTarget(ranges[index]!, scope, scrollContextRef.current);
		};
		// New queries start at the session's first match. Reopening the retained
		// query or receiving streamed content only refreshes; neither yanks scroll.
		refresh(lastQueryRef.current !== query);
		lastQueryRef.current = query;
		const schedule = () => {
			if (frame !== null) return;
			frame = window.requestAnimationFrame(() => { frame = null; refresh(false); });
		};
		const observer = new MutationObserver((records) => {
			if (shouldRefreshSessionFind(records, scope)) schedule();
		});
		observer.observe(scope, SESSION_FIND_OBSERVER_OPTIONS);
		window.addEventListener("resize", schedule);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", schedule);
			if (frame !== null) window.cancelAnimationFrame(frame);
			clearSessionFindHighlights();
		};
	}, [open, closing, query, scopeRef, scrollContextRef]);

	// Also clear on a session switch when Find was already closed.
	useEffect(() => clearSessionFindHighlights, []);

	const step = (direction: 1 | -1) => {
		const ranges = rangesRef.current;
		const index = stepSessionMatch(indexRef.current, ranges.length, direction);
		indexRef.current = index;
		identityRef.current = ranges[index] ? sessionRangeIdentity(ranges[index]!) : null;
		setResult({ index, count: ranges.length });
		publishHighlights(ranges, index);
		if (ranges[index] && scopeRef.current) scrollSessionTarget(ranges[index]!, scopeRef.current, scrollContextRef.current);
	};

	if (!open) return null;
	const buttonClass = "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40";
	return (
		<div
			role={closing ? undefined : "search"}
			aria-label={closing ? undefined : "Session Find"}
			aria-hidden={closing || undefined}
			inert={closing || undefined}
			data-closing={closing ? "" : undefined}
			data-testid="session-find"
			className={closing
				? "lh-no-drag lh-find-exit pointer-events-none flex h-10 shrink-0 items-center gap-2 border-b border-border px-6 font-ui text-sm"
				: "lh-no-drag lh-find-enter flex h-10 shrink-0 items-center gap-2 border-b border-border px-6 font-ui text-sm"}
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.stopPropagation(); // NEVER reach question/global Enter submits.
					if ((event.target as HTMLElement).tagName !== "INPUT" || composingQuestionKey(event)) return;
					event.preventDefault();
					step(event.shiftKey ? -1 : 1);
				} else if (event.key === "Escape") {
					if (composingQuestionKey(event) || !isInteractionScopeEligible(inputRef.current, controller)) return;
					controller?.claimEscape(event);
					event.preventDefault();
					event.stopPropagation();
					close();
				}
			}}
		>
			<SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
			<input
				ref={inputRef}
				aria-label="Find in session"
				placeholder="Find in session…"
				value={query}
				onChange={(event) => setQuery(event.target.value)}
				spellCheck={false}
				className="lh-input min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
			/>
			<output aria-live="polite" data-testid="session-find-count" className="shrink-0 text-xs tabular-nums text-muted-foreground">
				{query ? `${result.index + 1}/${result.count}` : ""}
			</output>
			<Hint label={uiText("Previous match")} binding="shift+enter" side="bottom">
			<button type="button" aria-label="Previous match" className={buttonClass}
				disabled={!result.count} onMouseDown={(event) => event.preventDefault()} onClick={() => step(-1)}>
				<ChevronUpIcon className="size-4" aria-hidden />
			</button>
			</Hint>
			<Hint label={uiText("Next match")} binding="enter" side="bottom">
			<button type="button" aria-label="Next match" className={buttonClass}
				disabled={!result.count} onMouseDown={(event) => event.preventDefault()} onClick={() => step(1)}>
				<ChevronDownIcon className="size-4" aria-hidden />
			</button>
			</Hint>
			<Hint label={uiText("Close Find")} binding="escape" side="bottom">
			<button type="button" aria-label="Close Find" className={buttonClass} onClick={close}>
				<XIcon className="size-4" aria-hidden />
			</button>
			</Hint>
		</div>
	);
}
