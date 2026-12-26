"use client";

import { useUiText } from "./ui-language";
import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { ConfidenceReadout } from "@/components/confidence-rail";
import { AnsweredOptionRow, ANSWERED_OPTION_LIST } from "@/components/question-option-presentation";
import { StatusBadge } from "@/components/ui/status-badge";
import { CaseMaterial } from "./case-material";
import { SubmittedImages } from "./submitted-images";
import { ThinkingBlock } from "@/components/thinking-block";
import { useDisclosure } from "@/components/disclosure-store";
import { PathText } from "@/components/file-path-chip";
import { ToolContentResponse } from "@/components/ai-elements/message";
import type { QuestionAnswerData } from "@/src/core";
import { answeredOptionLetters, answerForPresentation, optionBadgeLetter, parseAskInput, parseExplainInput, parseQuizInput } from "@/src/core";
import { useAppearance } from "@/components/settings/appearance";
import { questionCardLabel, questionCardStandIn } from "@/components/question-dock";
import {
	ANSWER_COLUMN_INSET_CSS,
	COLUMN_GAP_CSS,
	layoutFontKey,
	questionCardGeometry,
	rootRem,
} from "@/components/question-layout";
import { useQuestionLayout, type QuestionLayoutRequest } from "@/components/use-question-layout";
import { cn } from "@/lib/utils";
import { useUiEffect } from "@/components/ui-effects/hooks";
import { ExpandablePanel, FlipCard, MarkerHighlighter, ReactionPop, SlidingNumber, trackGlowPointer } from "@/components/ui-effects/primitives";

const MARKDOWN_TOKEN_RE = /[*_`~#[\]()<>\\$|=\r\n]|&(?:#\d+|#x[\da-fA-F]+|[a-zA-Z]+);|^\s*(?:[-+>]\s|-{3,}\s*$)|\d+\.\s|https?:\/\/|www\./;

/** Conservative plain-text fast path for single-paragraph text with no
 *  Markdown, math, code, HTML, link, or list tokens. Lets AnsweredCard skip
 *  mounting full Streamdown instances for plain short labels and questions. */
export function isPlainMarkdownText(text: string): boolean {
	return !MARKDOWN_TOKEN_RE.test(text);
}

function CardMarkdown({ children, className }: { children: string; className?: string }) {
	if (isPlainMarkdownText(children)) {
		return <p className={cn("lh-prose m-0 whitespace-pre-wrap break-words", className)}>{children}</p>;
	}
	return <ToolContentResponse className={className}>{children}</ToolContentResponse>;
}

/** The nearest scrolling ancestor (the transcript), for "near the screen". */
function scrollParent(el: HTMLElement): HTMLElement | null {
	const fast = el.parentElement?.closest<HTMLElement>(".overflow-y-auto, .overflow-auto");
	if (fast && /(auto|scroll)/.test(getComputedStyle(fast).overflowY)) return fast;
	for (let p = el.parentElement; p; p = p.parentElement) {
		if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
	}
	return null;
}

/**
 * Static rendering of an answered question (tool part in `output-available`).
 *
 * Quiz answers are GRADED: ✓/✗ marks, the correct answers, and the
 * explanation. Ask answers are NOT graded — a plain record of what was said.
 * (The v1 bug this pins: ask answers must never get quiz grading UI.)
 * Explain answers are graded by the MODEL in its next reply, not by the
 * client — the card reveals his answer, the committed correct answer, and
 * the explanation, with NO verdict chips (owner ruling 2026-09-27).
 */
export interface AnsweredCardProps {
	answer: QuestionAnswerData;
	input?: unknown;
	toolCallId?: string;
	explanationKey?: string;
	restored?: boolean;
}

export const AnsweredCard = memo(function AnsweredCard(props: AnsweredCardProps) {
	return <AnsweredCardBody key={props.toolCallId ?? ""} {...props} />;
});

function AnsweredCardBody({ answer: savedAnswer, input, toolCallId, explanationKey, restored = false }: AnsweredCardProps) {
	const uiText = useUiText();
	const answer = answerForPresentation(savedAnswer, input);
	const optionLetters = answeredOptionLetters(savedAnswer, input);
	const [whyOpen, setWhyOpen] = useDisclosure("why"); // the tucked explanation (predictions, owner 2026-10-03)
	const [flipOpen, setFlipOpen] = useState(false);
	const glowEnabled = useUiEffect("ac-glow-card");
	const activeGlow = glowEnabled && !restored;
	const rippleEnabled = useUiEffect("au-ripple-choice");
	const flipCardEnabled = useUiEffect("au-flip-card");
	const reactionPopEnabled = useUiEffect("b2-au-reaction-pop");

	// ADAPT QUESTION LAYOUT on the record (owner, session-appearance-layout):
	// an answered question gets two columns exactly when its question card
	// did — the same solver, measured on a stand-in of the question card
	// (questionCardStandIn) built from this card's own rendered markdown,
	// at the same reference width. The card stays full transcript width:
	// the answer column keeps the question card's width, the question takes
	// the rest. Measured once, the first time the card nears the screen.
	const { appearance } = useAppearance();
	const cardRef = useRef<HTMLDivElement>(null);
	const questionColRef = useRef<HTMLDivElement>(null);
	const questionTextRef = useRef<HTMLDivElement>(null);
	const detailsRef = useRef<HTMLDivElement>(null);
	const optionsRef = useRef<HTMLDivElement>(null);
	const adaptable = appearance.adaptiveQuestions && !!toolCallId && !answer.dismissed
		&& (answer.kind === "quiz" || answer.kind === "ask") && (answer.options?.length ?? 0) > 0;
	const [near, setNear] = useState(false);
	const [cardInner, setCardInner] = useState(0);
	const [rem, setRem] = useState(16);
	useEffect(() => {
		const card = cardRef.current;
		if (!adaptable || !card) return;
		if (typeof IntersectionObserver !== "function") { setNear(true); return; }
		const io = new IntersectionObserver((entries) => {
			const entry = entries.at(-1);
			if (entry) setNear(entry.isIntersecting);
		}, { root: scrollParent(card), rootMargin: "150% 0px" });
		io.observe(card);
		return () => io.disconnect();
	}, [adaptable]);
	useEffect(() => {
		const card = cardRef.current;
		if (!adaptable || !near || !card) return;
		// The card's inner width (its padding included, borders not) is the
		// question card's budget in the dock: the same transcript width.
		const measure = () => {
			setCardInner(card.clientWidth);
			setRem(rootRem(card.ownerDocument));
		};
		measure();
		if (typeof ResizeObserver !== "function") return;
		const ro = new ResizeObserver(measure);
		ro.observe(card);
		return () => ro.disconnect();
	}, [adaptable, near]);
	const fontKey = layoutFontKey(appearance);
	const geometry = questionCardGeometry(rem);
	const request: QuestionLayoutRequest | null = adaptable && near && cardInner > 0
		? { available: cardInner, base: geometry.base, floor: geometry.floor, key: fontKey }
		: null;
	const multiSelect = (answer.kind === "quiz" ? parseQuizInput(input)?.multiSelect : parseAskInput(input)?.multiSelect) ?? false;
	const dsh = process.env.LH_RELEASE_PREFIX === "dsh-";
	const label = uiText(questionCardLabel(answer.tool, answer.kind, answer.questionType));
	const layout = useQuestionLayout({
		cacheId: `answered|${toolCallId ?? ""}`,
		request,
		identity: toolCallId,
		live: () => {
			const card = cardRef.current;
			const question = questionColRef.current;
			const text = questionTextRef.current;
			if (!card || !question || !text) return null;
			return { root: card, question, options: optionsRef.current, observe: [text, detailsRef.current, optionsRef.current] };
		},
		parts: (live) => {
			const labels = [...(live.options?.querySelectorAll<HTMLElement>("[data-answered-option-label]") ?? [])];
			const standIn = questionCardStandIn(live.root.ownerDocument, {
				label,
				kind: answer.kind === "quiz" ? "quiz" : "ask",
				multiSelect,
				question: questionTextRef.current!,
				context: detailsRef.current,
				options: labels,
				optionLetters: answer.options?.map(({ index }) => optionLetters.get(index)),
			});
			return { root: live.root, ...standIn, media: { question: live.question, options: live.options } };
		},
	});
	const lastLayoutRef = useRef<typeof layout>(null);
	if (!adaptable) {
		lastLayoutRef.current = null;
	} else if (near && layout !== null) {
		lastLayoutRef.current = layout;
	}
	const activeLayout = adaptable ? (near ? layout : lastLayoutRef.current) : null;
	const columns = activeLayout?.kind === "columns" ? activeLayout : null;
	const columnStyle: CSSProperties | undefined = columns
		? { gridTemplateColumns: `minmax(0, 1fr) calc(${columns.answer}px - ${ANSWER_COLUMN_INSET_CSS})`, columnGap: COLUMN_GAP_CSS }
		: undefined;

	if (answer.dismissed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				<CaseMaterial input={input} history />
				<span className="lh-question-text font-medium">{answer.questionText}</span> {uiText("— skipped")}
			</div>
		);
	}

	const isQuiz = answer.kind === "quiz";
	const isExplain = answer.kind === "explain";
	const selectedIdx = new Set(answer.answers.map((a) => a.index));
	const correctIdx = new Set(answer.correctIndices ?? []);
	// The question's own context rides the ORIGINAL CALL, not the answer
	// snapshot (owner, 2026-10-12): the details line — and, for ask
	// questions, option descriptions — re-render from the persisted
	// arguments, so every existing transcript shows them too. The lean
	// snapshot (what the model sees, compactAnswerForModel) is untouched;
	// any parse failure or absent input renders exactly the older card.
	const askInput = answer.kind === "ask" ? parseAskInput(input) : undefined;
	const parsedDetails =
		askInput?.details ??
		(answer.kind === "quiz"
			? parseQuizInput(input)?.details
			: answer.kind === "explain"
			? parseExplainInput(input)?.details
			: undefined);
	const descByIndex = new Map((askInput?.options ?? []).map((o, i) => [i + 1, o.description]));

	return (
		<>
		{/* The reading channel LIFTED (owner round, 2026-10-05): thoughts
		    captured while reading are chronologically PRIOR to the question —
		    rendered as its own user-side block ABOVE the card, the unified
		    ThinkingBlock, instead of an inset inside the answer. Same muted
		    rail as before; the label is now plain "Your thinking". */}
		{(answer.readingThinking || answer.images?.readingThinking?.length) && (
			<ThinkingBlock testId="reading-thinking-block" label={dsh ? uiText("阅读思路") : uiText("YOUR THINKING")} text={answer.readingThinking ?? ""} images={answer.images?.readingThinking} />
		)}
		{/* [&>*:last-child]:mb-0 (owner round, 2026-10-07): on ask cards the
		    thinking row is the last child — its my-3 stacked with the card's
		    p-4 into a 28px void below (12px above); the card's own padding is
		    the bottom rhythm when a row ends the card. */}
		<div
			ref={cardRef}
			onPointerMove={activeGlow ? trackGlowPointer : undefined}
			className={cn(
				"rounded-xl border bg-card p-4 text-card-foreground [&>*:last-child]:mb-0",
				!restored && "lh-card-enter",
				activeGlow && "lh-fx-glow-edge",
				(rippleEnabled || reactionPopEnabled) && isQuiz && !answer.dontKnow && !restored && "relative",
				rippleEnabled && isQuiz && !answer.dontKnow && !restored && !answer.correct && "lh-fx-wrong-shake",
			)}
			data-testid="answered-card"
			data-question-layout={columns ? "columns" : "stacked"}
		>
			{reactionPopEnabled && isQuiz && !answer.dontKnow && !restored && (
				<ReactionPop
					triggerKey={toolCallId ?? answer.questionText}
					kind={answer.correct ? "correct" : "wrong"}
				/>
			)}
			{rippleEnabled && isQuiz && !answer.dontKnow && !restored && answer.correct && (
				<span aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
					<span className="lh-fx-correct-sweep block h-full w-1/3" style={{ background: "linear-gradient(90deg, transparent, color-mix(in oklab, var(--lh-success) 24%, transparent), transparent)" }} />
				</span>
			)}
			<CaseMaterial input={input} history />
			{/* Two columns (Adapt question layout): question left; options,
			    confidence and the answer right, centered; everything else full
			    width below. Stacked, the wrappers are display: contents — the
			    card is exactly the stacked one. */}
			<div className={columns ? "grid" : "contents"} style={columnStyle}>
			<div ref={questionColRef} className={columns ? "min-w-0 [&>*:last-child]:mb-0" : "contents"}>
			<div className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{/* The tool's OWN name first (owner 2026-10-09): probe-phase
			    cards label Probe/Recall — the phase boundary visible in the
			    transcript. No `tool` on old records: kind labels as before. */}
				{label}
				{isQuiz &&
					(answer.dontKnow ? (
						<StatusBadge text={dsh ? uiText("未作答") : uiText("didn't know")} />
					) : answer.correct ? (
						<StatusBadge text={dsh ? uiText("正确") : uiText("correct")} color="var(--lh-success)" />
					) : (
						<StatusBadge text={dsh ? uiText("错误") : uiText("incorrect")} color="var(--lh-error)" />
					))}
			</div>
			<div ref={questionTextRef} className="mb-3 font-medium">
				<CardMarkdown className="lh-question-text">{answer.questionText}</CardMarkdown>
			</div>
			{parsedDetails && (
				// The details line, same paint as the pending dock (owner,
				// 2026-10-12): full markdown, LaTeX included.
				<div ref={detailsRef} className="mb-3 text-sm text-muted-foreground">
					<CardMarkdown className="lh-question-text">{parsedDetails}</CardMarkdown>
				</div>
			)}
			</div>
			<div className={columns ? "flex min-w-0 flex-col justify-center" : "contents"}>

			{((answer.options?.length ?? 0) > 0 || answer.other) && (
				<div ref={optionsRef} className={ANSWERED_OPTION_LIST}>
					{answer.options?.map((opt) => {
						const sel = selectedIdx.has(opt.index);
						const key = isQuiz && correctIdx.has(opt.index);
						const letter = optionBadgeLetter(optionLetters.get(opt.index), opt.label);
						return (
							<AnsweredOptionRow key={opt.index} selected={sel} correct={isQuiz ? key : undefined} letter={letter}>
								<CardMarkdown className="lh-question-text">{opt.label}</CardMarkdown>
								{descByIndex.get(opt.index) && (
									// Ask-option subtext (owner, 2026-10-12): same markdown path
									// as the pending dock — LaTeX included. Quiz options carry
									// none (owner ruling 2026-09-26); the map stays empty for them.
									<CardMarkdown className="lh-question-text block text-muted-foreground">
										{descByIndex.get(opt.index)!}
									</CardMarkdown>
								)}
							</AnsweredOptionRow>
						);
					})}
					{/* The learner's own typed option is an OPTION — same container,
					    same selected styling as its siblings, not a loose quote
					    floating outside the list. Quotes keep the learner's words. */}
					{answer.other && (
						<div
							data-testid="answered-other"
							className="flex items-center gap-2 rounded-lg border border-primary bg-accent px-3 py-1.5"
						>
							<span>“<PathText text={answer.other} />”</span>
						</div>
					)}
				</div>
			)}

			{answer.text && <div className="lh-prose mt-2 whitespace-pre-wrap">“<PathText text={answer.text} />”</div>}
			<SubmittedImages images={answer.images?.answer} />

			{/* The confidence record (owner round 6): the slider's rail, disc
			    removed — the missing handle itself says "this is a record, not a
			    control". Same paint, same ticks, same ramp, same % read-out as the
			    live dock. Quiz answers only, and only when a confidence exists:
			    "I don't know" sent none (its slider was grayed out), explain and
			    ask never had one, and records from before the feature carry no
			    field — nothing to show, nothing rendered. */}
			{isQuiz && answer.confidence != null && (
				<ConfidenceReadout value={answer.confidence} className="mt-3" data-testid="answered-confidence" />
			)}
			{answer.dontKnow && isQuiz && (
				<div className="mt-2 text-sm text-muted-foreground">{dsh ? uiText("你选择了「我还不会」。") : uiText("Answered “I don't know”.")}</div>
			)}
			</div>
			</div>

			{((answer.thinking ?? answer.note) || answer.images?.thinking?.length) && (
				/* The SAME unified row (owner round, 2026-10-05): the quiz answer's
				    thinking is the identical collapsible ThinkingBlock — one
				    geometry, but NO band on the card (owner round five, 2026-10-07:
				    the accent lift read too light); rail only, heights identical. */
				<ThinkingBlock
					testId="your-thinking"
					label={dsh ? uiText("你的思路") : uiText("YOUR THINKING")}
					text={answer.thinking ?? answer.note ?? ""}
					images={answer.images?.thinking}
					inCard
				/>
			)}

			{/* px-3→removed: card p-4 + box px-3 double-inset sat the "Why" label deeper
			    than the option box edges (owner, round 3). Sides flush with everything
			    else; py-2 stays for vertical air. */}
			{isQuiz && answer.explanation && (
				/* The TUCKED explanation — ALL questions (owner, 2026-10-07): the
				   verdict shows, the explanation sits behind the Why toggle —
				   viewable, never center stage, unless Appearance → Start
				   expanded opens it. Identical to the prediction pattern it
				   generalizes (owner, 2026-10-03). */
				<div className="mt-2" data-testid="tucked-explanation">
					<button
						type="button"
						onClick={() => setWhyOpen((v) => !v)}
						aria-expanded={whyOpen}
						className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						{dsh ? whyOpen ? uiText("收起解析") : uiText("查看解析") : whyOpen ? uiText("Hide why") : uiText("Why")}
					</button>
					<ExpandablePanel open={whyOpen}>
						<div data-open-explanation={explanationKey} className="mt-1.5 rounded-lg bg-muted py-2 text-sm text-foreground/75">
							<span className="font-medium text-muted-foreground">{dsh ? uiText("解析") : uiText("Why:")}{" "}</span>
							{/* Keep the first paragraph beside the label, not every paragraph:
							   later paragraphs must retain their recovered document structure. */}
							<CardMarkdown className="inline [&>p:first-child]:inline [&>p:first-child]:m-0">{answer.explanation}</CardMarkdown>
						</div>
					</ExpandablePanel>
				</div>
			)}

			{/* The explain reveal (owner ruling 2026-09-27): the committed answer
			    — one field, reasoning included — shown on submit; no verdict,
			    the model's next reply IS the grading. */}
			{isExplain && answer.committed && (
				<div className="mt-3 rounded-lg bg-muted py-2 text-sm text-muted-foreground">
					<span className="font-medium text-foreground">{dsh ? uiText("参考答案") : uiText("The answer:")}{" "}</span>
					<CardMarkdown className="inline [&>p:first-child]:inline [&>p:first-child]:m-0">{answer.committed}</CardMarkdown>
				</div>
			)}

			{flipCardEnabled && ((isQuiz && answer.explanation) || (isExplain && answer.committed)) && (
				<div className="mt-2">
					<button
						type="button"
						onClick={() => setFlipOpen((v) => !v)}
						aria-expanded={flipOpen}
						className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						{flipOpen ? (dsh ? uiText("收起闪卡") : uiText("Hide flip card")) : (dsh ? uiText("闪卡复习") : uiText("Flip card"))}
					</button>
					{flipOpen && (
						<FlipCard
							className="mt-2"
							frontLabel={dsh ? uiText("翻看解析") : uiText("Show explanation")}
							backLabel={dsh ? uiText("翻回题目") : uiText("Show question")}
							front={
								<div className="space-y-2 text-sm">
									<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
										<span className="font-medium uppercase tracking-wide">{label}</span>
										{isQuiz && answer.confidence != null && (
											<span className="tabular-nums">
												<SlidingNumber value={`${answer.confidence}%`} />
											</span>
										)}
									</div>
									<CardMarkdown className="lh-question-text font-medium">{answer.questionText}</CardMarkdown>
									{answer.answers.length > 0 && (
										<div className="text-xs text-muted-foreground">
											{dsh ? uiText("你的选择：") : uiText("Your answer: ")}
											{answer.answers.map((a) => a.label).join(" / ")}
										</div>
									)}
									{answer.text && (
										<div className="text-xs text-muted-foreground">“<PathText text={answer.text} />”</div>
									)}
								</div>
							}
							back={
								<div className="space-y-2 text-sm">
									<div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
										{!restored && isQuiz ? (
											<MarkerHighlighter>
												{answer.dontKnow ? uiText("未作答") : answer.correct ? uiText("正确") : uiText("错误")}
											</MarkerHighlighter>
										) : isQuiz ? (answer.dontKnow ? uiText("未作答") : answer.correct ? uiText("正确") : uiText("错误")) : (dsh ? uiText("参考答案") : uiText("The answer:"))}
									</div>
									<CardMarkdown className="lh-question-text text-foreground/85">
										{(isQuiz ? answer.explanation : answer.committed) ?? ""}
									</CardMarkdown>
								</div>
							}
						/>
					)}
				</div>
			)}
		</div>
		</>
	);
}
