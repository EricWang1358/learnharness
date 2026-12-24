/** The native common practice pose fields, shared unchanged by plugin poses. */
import { Type } from "typebox";

/** One figure screenshot attached to a problem, by session image-snapshot id
 *  (minted by show_image — for a PDF, show_image with page/crop). The bytes
 *  stay in the record's imageSnapshots; the pose carries only the reference. */
export interface ProblemAttachment {
	snapshotId: string;
	caption?: string;
}

export const SNAPSHOT_ID_PATTERN = "^[a-f0-9]{64}$";
export const isSnapshotId = (value: unknown): value is string =>
	typeof value === "string" && new RegExp(SNAPSHOT_ID_PATTERN).test(value);

/** Does the statement point at a figure the learner must see (图中文字/如图所示/
 *  as shown in the figure…)? Such a pose is incomplete without an attachment:
 *  the learner cannot answer about an unseen figure. Pure display/admission
 *  predicate — deliberately narrow (headings and explicit references), so
 *  ordinary prose mentioning pictures does not trip it. */
const figureReference = /(?:图中|如图|下图|上图|所示图|如示意图|截图中|图片中|照片中|插图|(?:^|[\s（(])figure\s+\d+|as\s+(?:shown|pictured)\s+in)/iu;

export function problemReferencesFigure(statement: string): boolean {
	return figureReference.test(statement);
}

/** An inline markdown/HTML image inside the statement or case material counts
 *  as the figure being present (the DSH case-material path). */
export function problemHasInlineFigure(...texts: Array<string | undefined>): boolean {
	return texts.some((text) => text !== undefined && /!\[[^\]]*\]\(|<img[\s>]/i.test(text));
}

/** Strict conclude gate (the Q97 premature-end incident): a problem closes
 *  only on a learner submission that actually answers — never while the
 *  learner is still asking, and never with no submission at all. An explicit
 *  learner request to stop/end/skip always passes. Returns the refusal
 *  reason, or undefined when concluding may proceed. */
const explicitEndIntent = /(?:结束|停止|不做了|不做这题|跳过|下一题|换一题|别继续了|到此为止|算了)[。！!，,\s]*$/u;
const definitionalQuestion = /(?:什么是|是什么|什么意思|何谓|为什么|如何理解|怎么理解)[^。！？\n]{0,24}[？?]/u;

export function concludeRefusal(latestSubmission: string | undefined, outcome: string): string | undefined {
	if (outcome === "dismissed") return undefined;
	const text = latestSubmission?.trim() ?? "";
	if (text && explicitEndIntent.test(text)) return undefined;
	if (!text) return "no learner submission for the active problem yet — conclude only after the learner has answered in the thinking field (or explicitly asked to end it)";
	if (definitionalQuestion.test(text)) {
		return "the learner's latest submission still asks definitional/concept questions — teach the concept and keep the problem open; conclude only after a later submission that answers without unresolved questions";
	}
	const sentences = text.split(/[。！？.!?\n]+/u).map((s) => s.trim()).filter(Boolean);
	const questions = sentences.filter((s) => /^(?:为什么|怎么|如何|什么是|是什么|吗|呢)/u.test(s) || /(?:吗|么|呢)\s*$/.test(s));
	const declarative = sentences.filter((s) => !questions.includes(s)).join("").trim();
	if (questions.length > 0 && declarative.length < 40) {
		return "the learner's latest submission is mostly questions, not an answer — respond/teach and keep the problem open; conclude only after they commit an answer";
	}
	return undefined;
}

/** Does this assistant text end by putting an open prompt to the learner
 *  (a trailing question or an explicit "now you summarize/answer" ask)?
 *  Used to refuse a conclude issued in the very reply that asks. */
export function textEndsWithOpenPrompt(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (/[？?]$/.test(trimmed)) return true;
	const lastSentence = trimmed.slice(-200).split(/[。！？!?\n]/u).filter(Boolean).at(-1) ?? "";
	return /(?:请你|请用|试着|你来(?:回答|总结|说明)|用一句话|总结一下|说说你的)/u.test(lastSentence);
}

/** The single missing-figure verdict shared by admission (refuse the pose)
 *  and the dock/card degradation notice: the statement points at a figure,
 *  no attachment rides along, and no inline image covers it. */
export function problemFigureMissing(
	statement: string,
	sharedTexts: Array<string | undefined>,
	attachments?: ProblemAttachment[],
): boolean {
	return problemReferencesFigure(statement) && !attachments?.length &&
		!problemHasInlineFigure(statement, ...sharedTexts);
}

export const practiceProblemInputSchema = Type.Object({
	statement: Type.String({
		description:
			"REQUIRED — the problem as the learner sees it (markdown + LaTeX). Must be self-contained and " +
			"solvable from the session's material. NEVER announces the target proposition.",
	}),
	attachments: Type.Optional(
		Type.Array(
			Type.Object({
				snapshotId: Type.String({
					pattern: SNAPSHOT_ID_PATTERN,
					description:
						"Snapshot ID returned by show_image for this figure (for a PDF figure: show_image with the PDF path, page, and crop).",
				}),
				caption: Type.Optional(Type.String({ description: "Optional one-line caption shown under the figure." })),
			}),
			{
				minItems: 1,
				maxItems: 6,
				description:
					"OPTIONAL figure screenshots belonging to this problem, shown above the statement. REQUIRED when the statement refers to a figure the learner must see (图中文字 / 如图所示 / as shown in the figure …) — attach the actual screenshot via show_image first and pass its snapshotId; never make the learner answer about a figure they cannot see. Omit for text-only problems.",
			},
		),
	),
	mode: Type.Union([Type.Literal("recall"), Type.Literal("discrimination"), Type.Literal("composition")], {
		description: "REQUIRED — the demand mode: recall, discrimination, or composition (bare words, no quotes).",
	}),
	target: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description:
				"The proposition id(s) this problem exercises, from the session context's [id] list — include when " +
				"the material is in the map; OMIT entirely when it is not (a topic session poses untagged problems). " +
				"Names are normalized to ids at the seam; an unknown proposition is rejected.",
		}),
	),
	modelSolution: Type.String({
		description: "REQUIRED — the full solution, moves in order, committed BEFORE the learner sees the problem. This IS the reveal — conclude shows it verbatim; never re-author it.",
	}),
});
