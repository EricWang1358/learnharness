"use client";

import { useUiText } from "./ui-language";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ViewReaderRef } from "./session-view-readers";
import { ChevronRightIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { joinDictation, useDictationTarget, type DraftAppender } from "@/components/dictation";
import { useEnterSubmits } from "@/components/enter-submits";
import { useQuestionSubmitBinding } from "@/components/settings/appearance";
import { useOptionalInteractionLayers, type InteractionLayersController } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { PathInput } from "@/components/path-input";
import { PracticeAnswer, isPracticeFillBlank } from "./practice-answer";
import { ProblemFigure } from "./problem-attachments";
import { normalizeJudgeAnswer, type ProblemAttachment } from "@/src/core";
import { CaseMaterial } from "./case-material";
import { STACKED_AREA_PAD } from "./question-layout";
import type { PrepareThinkingSubmission } from "./plugin-submission-adapters";
import { LearnerImageStrip, useLearnerImageClipboard } from "./learner-image-clipboard";
import { LearnerImageButton } from "./learner-image-picker";
import { cn } from "@/lib/utils";
import { useUiEffect } from "@/components/ui-effects/hooks";
import { BlurReveal, CornerBrackets, ExpandablePanel, MagneticPill, MarkerHighlighter, SlidingNumber, TextMorph, trackGlowPointer } from "@/components/ui-effects/primitives";

/**
 * The practice dock (practice sessions, owner design 2026-10-04): an
 * ACTIVE problem replaces the chat composer — the persistent bottom blob
 * morphs into the problem. The agent's statement above; the learner's
 * half below — "Your thinking", a labeled field with ONE Send button
 * (owner round 2, 2026-10-05): Enter sends, Shift+Enter makes a newline.
 * There are no lanes — whether a submission claims an answer is apparent
 * from the thinking itself; the agent reads it. One problem may carry
 * many submissions; each starts a turn.
 *
 * DockOverlay owns collapse (scroll-up → slim bar). The draft survives
 * in PracticeDock even when the native answer field unmounts.
 *
 * The commitment (modelSolution, decisionPoints, …) rides the tool call's
 * arguments and is NOT rendered here — only the statement is the
 * learner's. Esc dismisses the problem (the layered-Esc chain; the
 * confirm dialog then the silent route) — claimed by the page, not here.
 */

export type PracticeGrading =
	| { state: "grading" }
	| { state: "submitted" | "interrupted"; includesImages: boolean; resume?: () => void };

export interface PracticeDockProps {
	retestProgress?: string;
	viewReader?: ViewReaderRef<string>;
	/** The active problem's tool-call id (submissions target it). */
	problemCallId: string;
	draftKey?: string;
	grading?: PracticeGrading;
	/** The pose's arguments — only the statement is the learner's (the
	 *  mode badge would edge toward announcing the target; dropped). */
	input: { statement: string; retestMultiple?: boolean; caseMaterial?: string; attachments?: ProblemAttachment[] };
	/** Collapse state, owned by the DockOverlay. */
	expanded: boolean;
	onExpand: () => void;
	/** text — POST {type:"thinking"} (one lane; the register is read from the text). */
	onSubmit: (text: string) => void;
	onPrepareSubmission?: PrepareThinkingSubmission;
	/** Host-owned alternative editor. The native statement/thinking/controls stay shared. */
	customInput?: {
		editor: ReactNode;
		thinking: string;
		onThinkingChange(value: string): void;
		ready: boolean;
		prepare: PrepareThinkingSubmission;
	};
	hasPendingInput?: boolean;
	preparing?: boolean;
	/** Escape in the thinking field stops dictation (threaded from the page). */
	onEscape?: () => void;
	/** Compaction is running for this chat (owner round 14): the thinking
	 *  POST would block on the server's compaction gate — disable submit
	 *  and say so in the hint row. The server registry is the real gate;
	 *  this is the affordance. */
	compactionRunning?: boolean;
}

const dshPractice = process.env.LH_RELEASE_PREFIX === "dsh-";

// A new exercise replaces the composer and grading replaces the answer
// field. Restore only abandoned focus, never a newer editor or selection.
export function resumePracticeInput(field: HTMLElement | null, controller: InteractionLayersController | null) {
	if (!field) return;
	const doc = field.ownerDocument;
	const active = doc.activeElement;
	if (active?.isConnected && active !== doc.body && active !== doc.documentElement) return;
	if (doc.getSelection?.()?.isCollapsed === false || !isInteractionScopeEligible(field, controller)) return;
	field.focus({ preventScroll: true });
}

export function PracticeDock({ viewReader, problemCallId, draftKey, grading, input, expanded, onExpand, onSubmit, onPrepareSubmission, customInput, hasPendingInput = false, preparing = false, onEscape, compactionRunning = false, retestProgress }: PracticeDockProps) {
	const uiText = useUiText();
	const label = retestProgress ? uiText("错题复测") + " · " + retestProgress : dshPractice ? uiText("练习题") : uiText("Problem");
	const controller = useOptionalInteractionLayers();
	const clipboard = useLearnerImageClipboard(Boolean(expanded && onPrepareSubmission && !customInput));
	const rootRef = useRef<HTMLElement>(null);
	const inputRef = useRef<HTMLDivElement>(null);
	const nativeDsh = dshPractice && !customInput;
	const gradingNow = grading?.state === "grading";
	const focusInput = () => {
		const field = inputRef.current;
		if (field && isInteractionScopeEligible(field, controller)) field.focus({ preventScroll: true });
	};
	useLayoutEffect(() => {
		if (nativeDsh && expanded) resumePracticeInput(inputRef.current, controller);
	}, [nativeDsh, expanded, problemCallId, draftKey, controller, gradingNow]);
	const [nativeThinking, setNativeThinking] = useState("");
	const [detailsOpen, setDetailsOpen] = useState(false);
	const glowEnabled = useUiEffect("ac-glow-card");
	const textureEnabled = useUiEffect("cu-texture-btn");
	const expandableEnabled = useUiEffect("cu-expandable-card");
	const magneticEnabled = useUiEffect("mp-magnetic-pill");
	const storageKey = nativeDsh && draftKey ? "lh.dsh.practice." + draftKey : undefined;
	useLayoutEffect(() => {
		if (!storageKey) return;
		try { setNativeThinking(window.sessionStorage.getItem(storageKey) ?? ""); }
		catch { /* The editing surface is also usable without browser storage. */ }
	}, [storageKey]);
	const custom = useRef(customInput); custom.current = customInput;
	const thinking = customInput ? customInput.thinking : nativeThinking;
	const setThinking = (value: string) => {
		if (custom.current) { custom.current.onThinkingChange(value); return; }
		setNativeThinking(value);
		if (!storageKey) return;
		try {
			if (value) window.sessionStorage.setItem(storageKey, value);
			else window.sessionStorage.removeItem(storageKey);
		} catch { /* Keep the current draft even if storage is full. */ }
	};
	// Ref MIRRORS the field ("nothing gets lost", the question-dock
	// discipline): a submit resuming after `await finishDictation()` reads
	// the tail, never a stale closure.
	const thinkingRef = useRef(thinking); thinkingRef.current = thinking;
	const editRevision = useRef(0);
	const changeThinking = (value: string) => {
		thinkingRef.current = value; editRevision.current++;
		setThinking(value);
	};
	useLayoutEffect(() => {
		if (!viewReader) return;
		const read = () => thinkingRef.current;
		viewReader.current = read;
		return () => { if (viewReader.current === read) viewReader.current = null; };
	}, [viewReader]);

	useDictationTarget(
		useCallback<DraftAppender>(
			(t, separator) => {
				const v = joinDictation(thinkingRef.current, t, separator, inputRef.current);
				thinkingRef.current = v; editRevision.current++;
				setThinking(v);
			},
			[],
		),
		true,
	);

	useLayoutEffect(() => { viewReader?.changed?.(); }, [viewReader, thinking]);
	const submittedText = () => {
		const raw = thinkingRef.current.trim();
		// Judge questions: bare A/B/对/错/T/F submitted by typing becomes
		// explicit 正确/错误 so the grader never sees an orphaned letter.
		return nativeDsh && !customInput && typeof input.statement === "string"
			? normalizeJudgeAnswer(input.statement, raw) : raw;
	};
	const submit = () => {
		if (compactionRunning || preparing || gradingNow) return;
		const prepare = customInput?.prepare ?? onPrepareSubmission;
		if (prepare) {
			if (customInput ? !customInput.ready : (!thinkingRef.current.trim() && !hasPendingInput && !clipboard.images.length)) return;
			let capturedRevision = editRevision.current;
			let capturedRaw = "";
			prepare(() => {
				capturedRevision = editRevision.current;
				capturedRaw = thinkingRef.current;
				return customInput ? thinkingRef.current : submittedText();
			}, () => {
				if (editRevision.current === capturedRevision && thinkingRef.current === capturedRaw) { thinkingRef.current = ""; setThinking(""); }
			}, customInput ? undefined : clipboard.capture);
			return;
		}
		const text = submittedText();
		if (text.length === 0) return;
		thinkingRef.current = "";
		setThinking("");
		onSubmit(text);
	};

	/* ENTER SUBMITS FROM ANYWHERE (owner round 6, 2026-10-05): dictation
	 * means the field is often never focused — the window-level Enter
	 * (typing surfaces and buttons excluded) submits the trace. Mounted
	 * while the dock is — collapsed bar included (the trace survives). */
	const shortcut = useQuestionSubmitBinding();
	const requireModifier = nativeDsh && shortcut === "mod+enter";
	useEnterSubmits(submit, rootRef, requireModifier);

	/* ── the collapsed bar ── */
	const bar = (
			<button
				ref={element => { if (!customInput) rootRef.current = element; }}
				type="button"
				data-testid="practice-dock-bar"
				onClick={onExpand}
				className="dock-variant flex w-full cursor-pointer items-center gap-2 px-4 py-3 text-left text-sm text-muted-foreground transition-colors hover:text-foreground"
			>
				<ChevronRightIcon className="size-4 shrink-0 rotate-90" />
				<span className="font-medium">{label}</span>
				<span className="min-w-0 flex-1 truncate">{input.statement}</span>
			</button>
		);
	if (!expanded && !customInput) return bar;

	/* ── the expanded form ── */
	const interactive = nativeDsh && typeof input.statement === "string";
	const fillBlank = interactive && isPracticeFillBlank(input.statement);
	return (
		<div
			ref={element => { rootRef.current = element; }}
			data-testid="practice-dock"
			data-problem={problemCallId}
			onPointerMove={glowEnabled ? trackGlowPointer : undefined}
			className={cn("relative", glowEnabled && "lh-fx-glow-edge")}
		>
			<CornerBrackets />
			{!expanded && bar}
			<div hidden={!expanded} className={expanded ? "dock-variant" : undefined}>
			{!customInput && <CaseMaterial key={problemCallId} input={input} />}
			{/* The agent's half: the 'Problem' eyebrow (mirroring the quiz
			    cards' label row — owner round, 2026-10-05) + the statement,
			    markdown + LaTeX rendered, capped by the measured column
			    (--dock-max-h; the old fixed 40vh cut long problems short). */}
			<div data-dock-scroll-area="" className={interactive
				? cn("max-h-[var(--dock-max-h,55dvh)] overflow-y-auto overscroll-contain border-b border-border/60", STACKED_AREA_PAD)
				: "max-h-[var(--dock-max-h,40vh)] overflow-y-auto overscroll-contain px-4 pt-3 pb-2"}>
				<div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					{magneticEnabled ? (
						<MagneticPill className="text-[11px] uppercase tracking-wide">
							{retestProgress ? (
								<>{uiText("错题复测")} · <SlidingNumber value={retestProgress} /></>
							) : label}
						</MagneticPill>
					) : (
						<MarkerHighlighter>
							{retestProgress ? (
								<>{uiText("错题复测")} · <SlidingNumber value={retestProgress} /></>
							) : label}
						</MarkerHighlighter>
					)}
					{expandableEnabled && (
						<button
							type="button"
							aria-expanded={detailsOpen}
							onClick={() => setDetailsOpen((v) => !v)}
							className="cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium normal-case tracking-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							{detailsOpen ? (dshPractice ? uiText("收起提示") : uiText("Hide tips")) : (dshPractice ? uiText("解题提示") : uiText("Tips"))}
						</button>
					)}
				</div>
				{expandableEnabled && (
					<ExpandablePanel open={detailsOpen} className="mb-2">
						<div className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
							{dshPractice
								? uiText(requireModifier ? "写出推导思路或直接选择答案，Ctrl+Enter 提交，Enter 换行。" : "写出推导思路或直接选择答案，Enter 提交，Shift+Enter 换行。")
								: uiText("Write your reasoning out loud. Enter submits, Shift+Enter adds a newline.")}
						</div>
					</ExpandablePanel>
				)}
				<BlurReveal key={problemCallId}>
					<ProblemFigure statement={input.statement} caseMaterial={input.caseMaterial} attachments={input.attachments} />
					{interactive ? (
						<PracticeAnswer statement={input.statement} retestMultiple={retestProgress ? input.retestMultiple : undefined}
							value={thinking} onChange={changeThinking} focusInput={focusInput} />
					) : (
						<div className="lh-prose text-[15px]">
							<ToolContentResponse className="lh-question-text">{input.statement}</ToolContentResponse>
						</div>
					)}
				</BlurReveal>
			</div>

			{customInput?.editor}

			{/* The learner's half: Enter SENDS (owner round 2, 2026-10-05);
			    Shift+Enter makes a newline — less to decide about. */}
			<div
				data-testid="practice-thinking-field"
				data-dock-answer={nativeDsh ? "" : undefined}
				onPointerMove={glowEnabled ? trackGlowPointer : undefined}
				className={cn(
					"m-1.5 rounded-[10px] border border-border/70 bg-background/60 transition-colors focus-within:border-primary/50",
					glowEnabled && "lh-fx-glow-edge",
				)}
			>
				<div className="flex flex-wrap items-center justify-between gap-x-2 px-2.5 pt-2 text-xs font-medium text-muted-foreground">
					<span className="uppercase tracking-wide">{fillBlank ? uiText("你的答案") : uiText("YOUR THINKING")}</span>
					{nativeDsh && grading && (grading.state === "grading" ? (
						<span role="status" data-testid="practice-grading" className="inline-flex items-center gap-1">
							<LoaderCircleIcon aria-hidden className="size-3 motion-safe:animate-spin" />
							<TextMorph text={uiText("正在批改…")} morphKey={grading.state} />
						</span>
					) : (
						<div className="flex flex-wrap items-center gap-x-2">
							<span role="status" data-testid="practice-recorded"
								title={uiText("主讲记录本题结果后，会显示“下一题”。")}>
								<TextMorph
									text={grading.state === "submitted" ? uiText("已提交，仍可补充") : uiText("批改未完成，作答已保存")}
									morphKey={grading.state}
								/>
							</span>
							<Hint
								label={grading.includesImages ? uiText("继续批改（含图片）") : uiText("继续批改")}
								description={uiText("请主讲检查上次作答并记录结果，不提交当前草稿。")}
								side="top"
							>
								<button type="button" data-testid="practice-resume-grading" disabled={!grading.resume || preparing || compactionRunning}
									className="inline-flex min-h-6 items-center gap-1 rounded px-1 text-primary hover:bg-primary/10 disabled:opacity-50"
									onClick={() => { focusInput(); grading.resume?.(); }}>
									<RefreshCwIcon aria-hidden className="size-3" />
									{grading.includesImages ? uiText("继续批改（含图片）") : uiText("继续批改")}
								</button>
							</Hint>
						</div>
					))}
				</div>
				<LearnerImageStrip clipboard={clipboard} />
				<PathInput
					ref={inputRef}
					onPasteImages={clipboard.onPasteImages}
					value={thinking}
					onValueChange={changeThinking}
					onKeyDown={(e) => {
						if (!isInteractionScopeEligible(e.currentTarget, controller)) return;
						// Esc ends dictation — stopPropagation claims it (the
						// keyboard machine) so the window chain doesn't also fire.
						if (e.key === "Escape" && onEscape) {
							controller?.claimEscape(e);
							e.preventDefault();
							e.stopPropagation();
							onEscape();
							return;
						}
						// Enter SENDS — the single lane (owner round 2, 2026-10-05);
						// Shift+Enter is the newline, ⌘/Ctrl+Enter the chord too.
						if (e.key === "Enter" && (e.metaKey || e.ctrlKey || (!requireModifier && !e.shiftKey))) {
							e.preventDefault();
							submit();
						}
					}}
					placeholder={fillBlank ? uiText("输入你的答案…") : dshPractice ? uiText("在这里写下或说出你的解题过程…") : uiText("Work here, think out loud.")}
					className={cn(
						"field-sizing-content lh-input max-h-64 min-h-16 w-full resize-none bg-transparent px-2.5 pb-2 outline-none placeholder:text-muted-foreground",
					)}
				/>
				{/* The submit row (owner round 4, 2026-10-05): IDENTICAL to the
				    question dock's — hint left, the SAME Button (h-9, px-3.5),
				    one p-1 row. Corner radii concentric: shell 16 − m-1.5 (6) =
				    field 10 − p-1 (4) = button 6. */}
				<div className="flex flex-wrap items-center justify-between gap-2 p-1">
					<LearnerImageButton onImages={clipboard.addFiles} disabled={preparing || gradingNow} />
					<span aria-hidden className="pl-1.5 text-xs text-muted-foreground">
						{dshPractice ? compactionRunning ? uiText("整理上下文…") : uiText(requireModifier ? "Ctrl ↵ 提交 · ↵ 换行" : "↵ 提交 · ⇧↵ 换行") : compactionRunning ? uiText("compacting session…") : uiText("↵ submits · ⇧↵ newline")}
					</span>
					<Button
						type="button"
						data-testid="practice-send"
						disabled={(customInput ? !customInput.ready : (!thinking.trim() && !hasPendingInput && !clipboard.images.length)) || compactionRunning || preparing || gradingNow}
						onClick={() => submit()}
						className={cn("ml-auto h-9 rounded-[6px] px-3.5 text-sm font-medium", textureEnabled && "lh-fx-texture-btn")}
					>
						{dshPractice ? uiText("提交作答") : customInput ? uiText("Submit") : uiText("Submit thinking")}
					</Button>
				</div>
			</div>
			</div>
		</div>
	);
}
