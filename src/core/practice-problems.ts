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
