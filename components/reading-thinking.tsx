"use client";

import { useUiText } from "./ui-language";
import { Hint } from "@/components/ui/hint";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Loader2Icon, MicIcon } from "lucide-react";
import { DictationStatus, joinDictation, METER_TICK_MS, rmsToMeter, useDictationTarget, type Dictation, type DraftAppender } from "@/components/dictation";
import { composingQuestionKey, pluginQuestionKeySuppressed } from "./plugin-question-keys";
import { PathInput } from "@/components/path-input";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";

// Keep meter ticks local: the editable draft shouldn't render at audio cadence.
function ReadingMeter({ levelRef }: Pick<Dictation, "levelRef">) {
	const [levels, setLevels] = useState(() => Array<number>(9).fill(0));
	useEffect(() => {
		const timer = setInterval(() => {
			const level = rmsToMeter(levelRef.current);
			setLevels(previous => [...previous.slice(1), level]);
		}, METER_TICK_MS);
		return () => clearInterval(timer);
	}, [levelRef]);
	return <span aria-hidden="true" className="flex h-4 items-center gap-[3px]">
		{levels.map((level, i) => <span key={i} className="w-0.5 rounded-full bg-current transition-[height] duration-75 motion-reduce:transition-none"
			style={{ height: 2 + Math.round(level * 14), opacity: level === 0 ? 0.65 : 1 }} />)}
	</span>;
}

/**
 * The reading-thinking field (owner design 2026-10-03, "two questions per
 * teaching unit"): a quiet textarea for thinking WHILE READING the
 * teaching prose — the same transfer channel the question dock's "Your
 * thinking" gives the answer, opened one phase earlier. It mounts while a
 * teach-phase check waits behind its reveal (the same cue that collapses
 * the check), rides the check answer as the SEPARATE `readingThinking`
 * channel (never conflated with the quiz thinking), and disappears with
 * the question.
 *
 * Dictation: while the check sits UNREVEALED this field is the primary
 * target (the dock releases its claim — dictated reading-thoughts land
 * here, not in the hidden quiz field); once the learner reveals the
 * check, the dock reclaims the default mic. The inline mic always targets
 * this question's reading notes.
 */
export function ReadingThinkingField({
	value,
	revision,
	onChange,
	onEscape,
	onOpen,
	claim,
	readOnly = false,
	inputRef,
	dictation,
}: {
	value: string;
	revision: number;
	onChange: (v: string) => void;
	/** Esc in the field stops dictation (threaded from the page's hook). */
	onEscape?: () => void;
	/** The check waits CLOSED — Enter opens it (owner, keyboard round
	 *  2026-10-06). The caller finishes any live dictation FIRST (the
	 *  flush lands here — the field is the live claim), then reveals.
	 *  Absent = the check is open: Enter keeps the dumping convention. */
	onOpen?: () => void;
	/** Primary dictation claim — true while the check is behind its reveal. */
	claim: boolean;
	readOnly?: boolean;
	inputRef?: RefObject<HTMLDivElement | null>;
	dictation?: Dictation;
}) {
	const uiText = useUiText();
	const fieldLabel = uiText("Thinking while reading");
	const controller = useOptionalInteractionLayers();
	const [draft, setDraft] = useState(value);
	// Appends may arrive back-to-back before React commits. Like Chat's
	// submit mirror, this ref includes every edit synchronously.
	const draftRef = useRef(value);
	// Keep the same target for the life of this question, even when starting
	// the recorder causes the parent to render a new onChange callback.
	const changeRef = useRef(onChange);
	useLayoutEffect(() => { changeRef.current = onChange; }, [onChange]);
	useLayoutEffect(() => { draftRef.current = value; setDraft(value); }, [revision, value]);
	const applyDraft = useCallback((next: string) => {
		draftRef.current = next;
		setDraft(next);
		changeRef.current(next);
	}, []);
	const append = useCallback<DraftAppender>((text, separator) => applyDraft(joinDictation(draftRef.current, text, separator, inputRef?.current)), [applyDraft, inputRef]);
	useDictationTarget(append, claim, readOnly);
	const owns = dictation?.destinationId === "reading";
	const active = owns && dictation.active;
	const recording = active && dictation.phase === "recording";
	const stopping = active && dictation.phase === "stopping";
	const label = stopping ? uiText("转写中") : active ? uiText("停止录音并填入阅读思路") : uiText("语音输入阅读思路");
	return (
		<div
			data-testid="reading-thinking-field"
			className="pointer-events-auto relative mb-2 rounded-2xl border bg-card/60 px-3 py-2 transition-colors focus-within:border-primary/50"
		>
			<div className="flex flex-wrap items-center justify-between gap-x-2 pb-1 text-xs font-medium text-muted-foreground">
				<span className="uppercase tracking-wide">{fieldLabel}</span>
				{active && <div className="mr-8 flex items-center gap-2">
					<DictationStatus phase={dictation.phase} clock={dictation.clock} cancelId="reading-dictation-cancel"
						onCancel={event => { if (isInteractionScopeEligible(event.currentTarget, controller)) dictation.cancel(); }} />
				</div>}
			</div>
			<PathInput
				ref={inputRef}
				readOnly={readOnly}
				aria-label={fieldLabel}
				value={draft}
				onValueChange={applyDraft}
				/* py-0.5 (owner round, 2026-10-07): the scrollbar fix. Source
				   Sans 3's font box is 22px at 16px; lh-input's 1.25 leading
				   gives a 20px line box — the content area sticks 1px below the
				   line, Chromium counts it in scrollHeight, and a zero-padding
				   textarea turns that into a permanent 1px scroll (the bar shows
				   empty and at every size below max-h). 2px of vertical padding
				   absorbs it — the same absorption the composer and dock fields
				   get implicitly from their py-2. Line-height stays 1.25 (the
				   caret law, typography round 2). */
				onKeyDown={(e) => {
					if (composingQuestionKey(e) || pluginQuestionKeySuppressed(e)) return;
					if (!isInteractionScopeEligible(e.currentTarget, controller)) return;
					if (e.key === "Escape") {
						controller?.claimEscape(e);
						// Esc stops dictation (the strip's rule) — claimed so the
						// window chain doesn't also read it as abort-turn.
						e.preventDefault();
						e.stopPropagation();
						onEscape?.();
						return;
					}
					// ENTER OPENS THE WAITING CHECK (owner, keyboard round
					// 2026-10-06): while the check sits closed, plain Enter
					// (and the universal ⌘/Ctrl+Enter) opens it — the dictation
					// flush lands HERE first via the caller's finishDictation,
					// so spoken thoughts ride along. Shift+Enter stays a newline.
					if (e.key === "Enter" && onOpen !== undefined && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
						e.preventDefault();
						e.stopPropagation();
						onOpen();
						return;
					}
					// The dock's dumping convention: plain Enter is a newline.
					// No submit button here — the check's own submit is this
					// field's carrier — so ⌘↵ just blurs.
					if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
						e.preventDefault();
						e.currentTarget.blur();
					}
				}}
				placeholder={uiText("Whatever comes to mind as you read.")}
				className={`field-sizing-content lh-input max-h-40 w-full resize-none bg-transparent py-0.5 outline-none placeholder:text-muted-foreground/70${recording ? " pr-14" : dictation ? " pr-8" : ""}`}
			/>
			{dictation && <Hint label={label} side="top">
				<button type="button" data-testid="reading-dictation-toggle"
					aria-label={label} aria-pressed={active}
					disabled={stopping || (dictation.active && !owns) || (readOnly && !active)}
					onClick={() => dictation.toggleFor({ id: "reading", append })}
					className={`absolute right-2 bottom-1.5 inline-flex h-7 items-center justify-center rounded-md transition-colors disabled:opacity-50 ${recording ? "w-14 cursor-pointer active:bg-destructive/30" : "w-7"} ${active
						? "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:bg-destructive/20"
						: "text-muted-foreground hover:bg-accent hover:text-foreground"}`}>
					{recording ? <ReadingMeter levelRef={dictation.levelRef} /> : active
						? <Loader2Icon className="size-4 animate-spin" /> : <MicIcon className="size-4" />}
				</button>
			</Hint>}
			{owns && dictation.error && <div role="alert" className="mt-1 pr-8 text-xs text-destructive">{dictation.error}</div>}
		</div>
	);
}
