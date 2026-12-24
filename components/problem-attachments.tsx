"use client";

import { SnapshotImage } from "./artifacts/image-card";
import { useUiText } from "./ui-language";
import { problemHasInlineFigure, problemReferencesFigure, type ProblemAttachment } from "@/src/core";

/** The figure screenshots belonging to a practice problem, shown above the
 *  statement (the 第80题 fix: a pose that refers to 图中文字 must carry the
 *  actual screenshot, never an OCR paraphrase). `chatId` is for surfaces
 *  outside the owning session (DSH retest), whose snapshots live in the
 *  source course's record. */
export function ProblemAttachments({ attachments, chatId }: { attachments?: ProblemAttachment[]; chatId?: string }) {
	if (!attachments?.length) return null;
	return (
		<div data-testid="problem-attachments" className="mb-3 space-y-3">
			{attachments.map((attachment) => (
				<SnapshotImage key={attachment.snapshotId} snapshotId={attachment.snapshotId}
					caption={attachment.caption} chatId={chatId} />
			))}
		</div>
	);
}

/** Legacy poses recorded before figure attachments existed can still refer
 *  to a figure that was never captured. Degrade honestly: say the figure is
 *  missing and let the learner answer with what is visible — never pretend
 *  the card is complete. New poses are refused at admission instead. */
export function MissingFigureNotice({ statement, caseMaterial, attachments }: {
	statement: string;
	caseMaterial?: string;
	attachments?: ProblemAttachment[];
}) {
	const uiText = useUiText();
	if (attachments?.length || problemHasInlineFigure(statement, caseMaterial) || !problemReferencesFigure(statement)) return null;
	return (
		<div role="note" data-testid="problem-figure-missing"
			className="mb-3 rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
			{uiText("原题配图未随题下发，仍可作答。")}
		</div>
	);
}
