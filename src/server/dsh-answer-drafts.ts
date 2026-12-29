import { bindDraftReceipts, type DraftNative } from "../../dsh-plugin/sync/answer-drafts.mjs";
import type { Submission } from "../../dsh-plugin/sync/schema.mjs";
import type { SessionEvidenceEvent } from "../core/session-evidence.ts";
import { pendingQuestionOf } from "../core/native-messages.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { toolQuestionKind } from "../core/pending.ts";
import { questionContext, questionDisplayOptions } from "../core/question-core.ts";
import { parseQuestionInput } from "../core/tool-parts.ts";
import { desktopSource } from "./dsh-sync-book.ts";
import { hashText } from "./dsh-workspaces.ts";

// A message may contain several questions, and a teacher may reuse a call id.
// The revision also binds the exact displayed exercise in the draft store.
export function desktopOccurrence(message: string, part: number, call: string) {
	return hashText(JSON.stringify([message, part, call]));
}

// Compare only visible authored labels and occurrence metadata. Avoid
// rehashing every question in long lessons on every projection refresh.
// Never retain the native transcript, tool arguments or the answer key.
export function desktopReceipts(snap: Submission) {
	const poses: { pose: SessionEvidenceEvent; multi: boolean }[] = [];
	bindDraftReceipts(snap, (occurrence, card) => {
		for (let i = poses.length - 1; i >= 0; i--) {
			const { pose, multi } = poses[i]!;
			if (!pose.callId || !pose.tool || pose.text !== card.stem || (pose.context || undefined) !== (card.context || undefined)) continue;
			const kind = toolQuestionKind(pose.tool);
			if (kind === "ask" || multi !== card.multi || (kind === "quiz") !== card.confidence ||
				desktopOccurrence(pose.messageId, pose.partIndex, pose.callId) !== occurrence) continue;
			// Evidence has already normalized and deduplicated the authored options.
			// Supply distinct placeholders so duplicate labels stay distinct.
			const labels = pose.options?.map(({ label }, index) => ({ label, value: String(index) }));
			const { options } = questionDisplayOptions(labels, kind, multi, pose.callId);
			if (options.length === card.options.length && options.every((o, j) => o.label === card.options[j])) return true;
		}
		return false;
	});
	return (pose: SessionEvidenceEvent, multi: boolean) => poses.push({ pose, multi });
}

// Construct only from the stored pending question. Never transport tool inputs,
// commitments, hidden option values, provider settings, or the answer key.
export function desktopPending(record: ChatRecord, binding: unknown): DraftNative | undefined {
	const pending = pendingQuestionOf(record.messages);
	if (!pending || binding !== JSON.stringify([pending.messageId, pending.contentIndex, pending.toolCallId])) return;
	const kind = toolQuestionKind(pending.tool);
	if (kind === "ask") return;
	const input = parseQuestionInput(pending.tool, pending.input);
	if (!input) return;
	const multi = "multiSelect" in input && input.multiSelect === true;
	const { options } = questionDisplayOptions("options" in input ? input.options : undefined, kind, multi, pending.toolCallId);
	return {
		source: desktopSource(record.id), channel: "desktop",
		occurrence: desktopOccurrence(pending.messageId, pending.contentIndex, pending.toolCallId),
		card: {
			stem: input.question, options: options.map(o => o.label), multi,
			confidence: kind === "quiz", canSkip: kind === "quiz", context: questionContext(input, input.details),
		},
	};
}
