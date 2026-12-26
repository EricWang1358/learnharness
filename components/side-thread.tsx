"use client";

import { useUiText } from "./ui-language";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, CornerDownLeft, MessageCircleQuestion, Mic, Square } from "lucide-react";
import { actionForBinding, collectCitations, eventBinding, isAntigravitySideContinuationUnavailable, SIDE_QUOTE_MAX_CHARS, SIDE_QUESTION_MAX_CHARS, type TextSelector, type TutorCitation } from "@/src/core";
import { DictationStatus, rmsToMeter, type Dictation } from "./dictation";
import { CitationActionsContext } from "./citation-chip";
import { MessageResponse } from "./ai-elements/message";
import { BrailleSpinner } from "./braille-spinner";
import { Hint } from "@/components/ui/hint";
import { Textarea } from "./ui/textarea";
import { FloatingPinButton, FloatingWindow, FloatingWindowHeader } from "./floating-window";
import type { FloatingFrame, FloatingViewport } from "./floating-window-geometry";
import { placeSideThread } from "./side-thread-float";
import { nativeSelectionAction, type SelectionAction } from "./selection-action-registry";
import type { SideThreadAnchor, SideThreadOpenArgs, SideThreadState } from "./use-side-thread";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { useRightPanelChrome } from "./right-panel";

/** Ask always opens the selected teaching segment's ONE conversation. Cite
 * is an independent action that inserts a chip into the main/thinking field. */
export function createSideQuestionActions({ open }: { open: (args: SideThreadOpenArgs) => void }): SelectionAction[] {
	return [nativeSelectionAction({
		id: "side-ask", name: "Ask", ariaLabel: "Ask a side question about this selection", icon: MessageCircleQuestion, visible: () => true,
		disabledLabel: (capture) => capture.selector.text.length > SIDE_QUOTE_MAX_CHARS ? "Shorten selection" : null,
		onSelect: (capture) => {
			const { text, start, end, prefix, suffix } = capture.selector;
			open({ anchor: { kind: "range", range: capture.range.cloneRange() }, passage: {
				text, sourceMessageId: capture.messageId, selector: { start, end, prefix, suffix },
			} });
			return true;
		},
	})];
}
export function sideThreadPlaceholder(state: SideThreadState): string {
	return state.pendingPassage ? "Ask about this passage…" : state.messages.length ? "Ask a follow-up…" : "Ask a side question…";
}
export interface SideThreadHandlers {
	dictation?: Pick<Dictation, "phase" | "active" | "error" | "clock" | "toggle" | "finish"> &
		Partial<Pick<Dictation, "cancel" | "levelRef">> & { blocked: boolean };
	readDraft?: () => string;
	draft?: string;
	onDraftChange?: (text: string) => void;
	onAsk: (question: string, retry?: boolean) => Promise<boolean>;
	onStop: () => void;
	onExpand: () => void;
	onFloat: () => void;
	onClose: () => void;
	onCurrentStep?: () => void;
}
function Passage({ text, chatId, sourceMessageId, selector, citation: savedCitation }: { text: string; chatId?: string; sourceMessageId?: string; selector?: Omit<TextSelector, "text">; citation?: TutorCitation }) {
	const uiText = useUiText();
	const actions = useContext(CitationActionsContext);
	const quote = <blockquote className="line-clamp-3 border-l-2 border-border pl-2 text-xs italic text-muted-foreground">{text}</blockquote>;
	if (!actions?.openSource || (!savedCitation && (!chatId || !sourceMessageId))) return quote;
	const citation: TutorCitation = savedCitation ?? { version: 1, chatId: chatId!, messageId: sourceMessageId!, text,
		...(selector ?? { start: 0, end: text.length, prefix: "", suffix: "" }) };
	return <Hint label={uiText("Show in the lesson")} side="top">
		<button type="button" data-testid="side-passage-link" aria-label={uiText("Show the quoted tutor text")}
			className="cursor-pointer rounded-sm text-left hover:bg-accent/50" onClick={(event) => actions.openSource!(citation, event.currentTarget)}>{quote}</button>
	</Hint>;
}

/** Sample locally: microphone frames must not rerender the chat/composer. */
function SideInputMeter({ levelRef }: { levelRef?: { current: number } }) {
	const uiText = useUiText();
	const [level, setLevel] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setLevel(rmsToMeter(levelRef?.current ?? 0)), 60);
		return () => clearInterval(timer);
	}, [levelRef]);
	return <span data-testid="side-input-meter" role="meter" aria-label={uiText("Microphone input level")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}
		className="flex h-4 items-center gap-px text-error">
		{[0.6, 1, 0.6].map((scale, index) => <span key={index} aria-hidden="true" className="h-3.5 w-0.5 origin-bottom rounded-full bg-current transition-transform duration-75 motion-reduce:transition-none" style={{ transform: `scaleY(${(2 + 12 * scale * level) / 14})` }} />)}
	</span>;
}

/** #451's companion body, rendering the durable raw messages supplied by
 * #487's service. There is no sharing toggle, generated note, or deletion. */
export function SideThreadBody({ state, chatId, draft, readDraft, dictation, onDraftChange, onAsk, onStop, onExpand, onFloat, onClose, onCurrentStep, onDragStart }: {
	state: SideThreadState; chatId?: string; onDragStart?: (event: React.PointerEvent<HTMLElement>) => void;
} & SideThreadHandlers) {
	const uiText = useUiText();
	const controller = useOptionalInteractionLayers();
	const panelChrome = useRightPanelChrome();
	const [question, setQuestion] = useState(draft || state.failedQuestion || "");
	const draftRef = useRef(question);
	const draftWriter = useRef(onDraftChange); draftWriter.current = onDraftChange;
	const editRevision = useRef(0);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);
	const changeDraft = (text: string) => {
		if (text !== draftRef.current) editRevision.current++;
		draftRef.current = text; setQuestion(text); draftWriter.current?.(text);
	};
	useEffect(() => {
		if (state.failedQuestion && !draftRef.current.trim()) {
			if (state.failedQuestion !== draftRef.current) editRevision.current++;
			draftRef.current = state.failedQuestion; setQuestion(state.failedQuestion); draftWriter.current?.(state.failedQuestion);
		}
	}, [state.failedQuestion]);
	useLayoutEffect(() => {
		if (draft !== undefined && draft !== draftRef.current) {
			editRevision.current++;
			draftRef.current = draft; setQuestion(draft);
		}
	}, [draft]);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	useEffect(() => { if (!state.restored && isInteractionScopeEligible(inputRef.current, controller)) inputRef.current?.focus({ preventScroll: true }); }, [state.mode, state.restored, controller]);
	useEffect(() => {
		const scroll = scrollRef.current;
		if (scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 160) scroll.scrollTop = scroll.scrollHeight;
	}, [state.messages, state.streamText]);
	const submit = async () => {
		if (state.answering || !isInteractionScopeEligible(inputRef.current, controller)) return;
		if (dictation?.active) {
			try { await dictation.finish(); }
			catch { return; } // Keep the draft and inline dictation error.
		}
		if (!isInteractionScopeEligible(inputRef.current, controller)) return;
		// A dictation flush updates the saved draft synchronously, before
		// React commits its new prop. Never submit the pre-flush local text.
		const sent = readDraft?.() ?? draftRef.current;
		if (!sent.trim()) return;
		const submittedRevision = editRevision.current;
		// An accepted older question must not erase a later edit (including across
		// popover/panel remounts) that reuses its text.
		if (await onAsk(sent) && mountedRef.current && editRevision.current === submittedRevision &&
			(readDraft?.() ?? draftRef.current) === sent) changeDraft("");
	};
	const last = state.messages.at(-1);
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="side-thread" onKeyDown={(event) => {
				if (!isInteractionScopeEligible(event.currentTarget, controller)) return;
				if (dictation && actionForBinding(eventBinding(event.nativeEvent)) === "toggle-dictation") {
					event.preventDefault(); event.stopPropagation(); dictation.toggle();
				} else if (event.key === "Enter") {
					// This companion owns its controls even when docked. Preserve
					// native button activation, but never submit the main question.
					event.stopPropagation();
				}
			}}>
			{!panelChrome && <FloatingWindowHeader title={uiText("Side question")} testId="side-thread-header" startDrag={onDragStart}
				icon={<MessageCircleQuestion aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
				actions={<FloatingPinButton unpin={state.mode === "panel"} label={state.mode === "popover" ? uiText("Dock side conversation") : uiText("Float side conversation")}
					title={state.mode === "popover" ? uiText("Pin to side") : uiText("Unpin to float")} onClick={state.mode === "popover" ? onExpand : onFloat} />}
				close={onClose} closeLabel={uiText("Close side conversation")} />}
			<div ref={scrollRef} data-side-scroll="" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto font-prose">
				{state.messages.map((message) => (
					<div key={message.id} data-testid={message.role === "user" ? "side-learner-message" : "side-helper-message"} className={message.role === "user" ? "lh-card-enter ml-auto flex w-fit max-w-[70%] flex-col gap-1.5 rounded-xl bg-muted px-3 py-2 text-sm [overflow-wrap:anywhere]" : "lh-card-enter flex flex-col gap-1.5 text-sm"}>
						{message.quotes?.map((quote, index) => <Passage key={index} text={quote} citation={collectCitations(message.quoteCitations?.[index] ?? "")[0]?.citation} />)}
						{message.role === "user" ? <p className="whitespace-pre-wrap font-medium">{message.text}</p> : <MessageResponse>{message.text}</MessageResponse>}
						{message.stopped && <span className="font-ui text-xs text-muted-foreground">{uiText("Stopped")}</span>}
						{message.error && <span role="alert" className="text-xs text-destructive">{isAntigravitySideContinuationUnavailable(message.error)
							? uiText("This answer could not be linked to a reusable Antigravity session.")
							: message.error}</span>}
					</div>
				))}
				{state.answering && <div data-testid="side-streaming-answer" className="text-sm">
					{state.streamText ? <MessageResponse streaming>{state.streamText}</MessageResponse> : <BrailleSpinner label={uiText("Answering")} />}
				</div>}
				{state.error && <p role="alert" className="lh-card-enter text-xs text-destructive">{state.error}</p>}
				{!state.answering && (last?.role === "user" || (last?.role === "assistant" && last.error !== undefined)) && (
					<button type="button" className="self-start font-ui text-xs text-muted-foreground hover:text-foreground" onClick={() => void onAsk("", true)}>{uiText("Retry answer")}</button>
				)}
			</div>
			<div className="flex flex-col gap-1.5 font-prose">
				{onCurrentStep && <button type="button" data-testid="side-current-step" className="flex items-center gap-1.5 self-start font-ui text-xs text-muted-foreground hover:text-foreground" onClick={onCurrentStep}>
					{uiText("Go to current step")} <ArrowRight aria-hidden="true" className="size-3.5" />
				</button>}
				{state.pendingPassage && <Passage text={state.pendingPassage.text} chatId={chatId} sourceMessageId={state.pendingPassage.sourceMessageId} selector={state.pendingPassage.selector} />}
				{dictation?.error && <p role="alert" className="font-ui text-xs text-destructive">{dictation.error}</p>}
				{dictation?.active && dictation.cancel && <div data-testid="side-dictation-status" className="flex items-center justify-end gap-2 font-ui text-xs text-muted-foreground">
					<DictationStatus phase={dictation.phase} clock={dictation.clock} cancelId="side-dictation-cancel"
						onCancel={event => { if (isInteractionScopeEligible(event.currentTarget, controller)) dictation.cancel?.(); }} />
				</div>}
				<div className="flex items-end gap-1.5">
					<div data-testid="side-composer-surface" className="relative min-w-0 flex-1 rounded-[10px] border bg-card focus-within:border-primary/50">
					<Textarea ref={inputRef} aria-label={uiText("Side question")} data-testid="side-thread-input" className="min-h-9 resize-none border-0 bg-transparent pr-14 font-prose text-sm shadow-none focus-visible:ring-0 dark:bg-transparent" rows={1}
						value={question} maxLength={SIDE_QUESTION_MAX_CHARS} placeholder={uiText(sideThreadPlaceholder(state))} onChange={(event) => changeDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing || !isInteractionScopeEligible(inputRef.current, controller)) return;
							if (event.key === "Enter" && (!event.shiftKey || event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); void submit(); }
							else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
						}} />
					{dictation && <div className="absolute right-1 bottom-1 flex h-7 items-center gap-1">
						{dictation.phase === "recording" && <SideInputMeter levelRef={dictation.levelRef} />}
						<Hint label={dictation.error ?? (dictation.active ? uiText("Stop side dictation") : uiText("Dictate side question"))} action={dictation.error ? undefined : "toggle-dictation"} side="top">
							<button type="button" data-testid="side-dictation-toggle"
								aria-label={dictation.active ? uiText("Stop side dictation") : uiText("Start side dictation")} aria-pressed={dictation.active}
								disabled={dictation.blocked || dictation.phase === "stopping"} onClick={event => { if (isInteractionScopeEligible(event.currentTarget, controller)) dictation.toggle(); }}
								className={`flex size-7 items-center justify-center rounded-md transition-[color,background-color,transform] duration-150 ease-[var(--lh-ease-apple)] active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:opacity-40 ${dictation.active ? "bg-error/15 text-error" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}>
								{dictation.active && dictation.cancel ? <Square aria-hidden="true" className="size-3.5" /> : <Mic aria-hidden="true" className="size-3.5" />}
							</button>
						</Hint>
					</div>}
					</div>
					<Hint label={state.answering ? uiText("Stop side answer") : uiText("Send side question")} binding={state.answering ? undefined : "enter"} side="top">
						<button type="button" aria-label={state.answering ? uiText("Stop side answer") : uiText("Send side question")}
							disabled={!state.answering && !question.trim() && !dictation?.active} onClick={state.answering ? onStop : () => void submit()}
							className={`flex size-9 shrink-0 items-center justify-center rounded-[10px] transition-[color,background-color,transform] duration-150 ease-[var(--lh-ease-apple)] active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 ${state.answering ? "bg-secondary text-foreground hover:bg-accent" : "bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"}`}>
							{state.answering ? <Square aria-hidden="true" className="size-4" /> : <CornerDownLeft aria-hidden="true" className="size-5" />}
						</button>
					</Hint>
				</div>
			</div>
		</div>
	);
}

function anchorPlacement(anchor: SideThreadAnchor, composer: () => HTMLElement | null, dockAnchor?: () => HTMLElement | null): Pick<Parameters<typeof placeSideThread>[0], "kind" | "rect"> {
	if (anchor.kind === "range") {
		const lines = Array.from(anchor.range.getClientRects()).filter((rect) => rect.width || rect.height);
		if (lines.length) return { kind: "rect", rect: lines.at(-1)! };
	}
	const input = anchor.kind === "element" ? null : composer();
	const element = anchor.kind === "element" ? anchor.element : input?.closest('[data-testid="composer"]')?.parentElement ?? input;
	const kind = anchor.kind === "composer" ? "composer" : "rect";
	if (element?.isConnected) return { kind, rect: element.getBoundingClientRect() };
	const dock = kind === "composer" ? dockAnchor?.() : null;
	if (dock?.isConnected) return { kind: "dock", rect: dock.getBoundingClientRect() };
	return { kind, rect: new DOMRect(Math.max(8, window.innerWidth - 440), 80, 400, 0) };
}


/** Retains #451's anchored placement and draggable header; all eight
 * borders/corners resize the floating window without changing the dock.
 * Render as native session content, not a body portal: whole-session surfaces
 * must cover/inactivate this companion without closing it or losing its draft. */
export function SideThreadPopover({ state, chatId, composer, dockAnchor, onInitialFrame, onFrameCommit, ...handlers }: {
	state: SideThreadState; chatId: string; composer: () => HTMLElement | null; dockAnchor?: () => HTMLElement | null;
	onInitialFrame?: (frame: FloatingFrame) => void; onFrameCommit?: (frame: FloatingFrame) => void;
} & SideThreadHandlers) {
	const uiText = useUiText();
	const controller = useOptionalInteractionLayers();
	const boxRef = useRef<HTMLDivElement>(null);
	const anchor = state.anchor;
	const observeAnchor = useCallback((box: HTMLElement) => ({
		// The main column moves when a right tab opens/resizes; the dock can reflow on its own.
		area: box.parentElement?.firstElementChild,
		dock: dockAnchor?.() ?? null,
	}), [dockAnchor]);
	const getAnchorRect = useCallback(() => anchorPlacement(anchor, composer, dockAnchor).rect, [anchor, composer, dockAnchor]);
	const place = useCallback((box: HTMLElement, viewport: FloatingViewport) => {
		const surface = box.querySelector<HTMLElement>("[data-floating-surface]");
		const content = (surface?.firstElementChild ?? box.firstElementChild) as HTMLElement | null;
		const scroller = box.querySelector<HTMLElement>("[data-side-scroll]");
		const natural = (content?.scrollHeight ?? 0) + (scroller ? scroller.scrollHeight - scroller.clientHeight : 0);
		const source = anchorPlacement(anchor, composer, dockAnchor);
		const dock = source.kind === "rect" ? dockAnchor?.()?.getBoundingClientRect() : undefined;
		return placeSideThread({ ...source, dock, viewport, contentHeight: natural + 26 });
	}, [anchor, composer, dockAnchor]);
	return <FloatingWindow boxRef={boxRef} title={uiText("Side question")} testId="side-thread-popover" resizeTestPrefix="side-thread-resize"
		zIndex={60} place={place} observeAnchor={observeAnchor} getAnchorRect={getAnchorRect} initialFrame={state.initialFrame} onFrameCommit={onFrameCommit}
		onPlaced={() => {
			const box = boxRef.current;
			if (!box || state.restored) return;
			if (onInitialFrame) {
				const { left: x, top: y, width, height } = box.getBoundingClientRect();
				if (width > 0 && height > 0) onInitialFrame({ x, y, width, height });
			}
			if (isInteractionScopeEligible(box, controller)) box.querySelector<HTMLElement>('[data-testid="side-thread-input"]')?.focus({ preventScroll: true });
		}}>
		{startDrag => <SideThreadBody key={state.threadId} state={state} chatId={chatId} {...handlers} onDragStart={startDrag} />}
	</FloatingWindow>;
}
export function SideThreadPanel({ children }: { children: ReactNode }) {
	const uiText = useUiText();
	return <aside aria-label={uiText("Side question")} data-testid="side-thread-panel" className="flex min-h-0 min-w-0 flex-1 flex-col p-3">{children}</aside>;
}
