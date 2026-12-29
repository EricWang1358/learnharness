import type { SharedValue } from "@/dsh-plugin/src/answer-exchange.jsx";
import { CONFIDENCE_STOPS, DEFAULT_CONFIDENCE_INDEX, toolQuestionKind, type AnswerRequest, type PendingQuestion, type QuestionData, type QuestionFormDraft } from "@/src/core";
import type { ClassroomDraft } from "./drafts";

/** A transient stream id is never a cross-client identity. The host resolves
 * this tuple against its own live record, including the echoed call id. */
export function nativeAnswerKey(pending: PendingQuestion | null, reviewing: boolean) {
	if (!pending || reviewing || pending.messageId.startsWith("c_") || toolQuestionKind(pending.tool) === "ask") return;
	return JSON.stringify([pending.messageId, pending.contentIndex, pending.toolCallId]);
}

// Only the learner's visible answer channels may cross the workspace boundary.
// Never serialize a tool invocation, answer key, pasted file or reading notes.
export function shareAnswer(pending: PendingQuestion, local?: ClassroomDraft): SharedValue | undefined {
	const form = local?.form;
	if (!form || local.review || form.selection.otherSelected) return;
	const kind = toolQuestionKind(pending.tool);
	if (kind === "ask") return;
	const quiz = kind === "quiz";
	const confidence = CONFIDENCE_STOPS[quiz ? form.confidenceIndex : DEFAULT_CONFIDENCE_INDEX];
	if (confidence === undefined) return;
	return {
		text: quiz ? "" : form.text,
		thinking: quiz ? form.thinking : "",
		picks: quiz ? [...form.selection.selected] : [],
		dontKnow: quiz && form.selection.dontKnow,
		confidence, followup: "",
	};
}

export function answerForm(value: SharedValue, pending: PendingQuestion, optionCount: number, multi: boolean): QuestionFormDraft | undefined {
	const { text, thinking, picks, dontKnow, confidence, followup } = value;
	const confidenceIndex = CONFIDENCE_STOPS.indexOf(confidence);
	const kind = toolQuestionKind(pending.tool);
	if (confidenceIndex < 0 || followup || kind === "ask") return;
	if (kind === "quiz" ? text || !optionCount : picks.length || dontKnow || thinking || confidenceIndex !== DEFAULT_CONFIDENCE_INDEX) return;
	if (new Set(picks).size !== picks.length || (!multi && picks.length > 1) || (dontKnow && picks.length)) return;
	if (picks.some(index => !Number.isSafeInteger(index) || index < 0 || index >= optionCount)) return;
	return { selection: { selected: new Set(picks), otherSelected: false, dontKnow }, thinking, text, other: "", confidenceIndex };
}

/** Resolve positions against the mounted, deterministically shuffled dock.
 * The ordinary submit pipeline still owns answer validation and grading. */
export function queuedAnswer(question: QuestionData, value: SharedValue): AnswerRequest | undefined {
	if (question.kind === "quiz") {
		if (!value.dontKnow && !value.picks.length) return;
		return { values: value.picks.map(index => question.options[index]!.value), dontKnow: value.dontKnow,
			thinking: value.thinking.trim() || undefined, confidence: value.confidence };
	}
	if (question.kind === "explain" && value.text.trim()) return { values: [], text: value.text, dontKnow: false };
}

export function sameAnswer(a?: SharedValue, b?: SharedValue) {
	return a === b || !!a && !!b && a.text === b.text && a.thinking === b.thinking &&
		a.confidence === b.confidence && a.dontKnow === b.dontKnow && a.followup === b.followup &&
		a.picks.length === b.picks.length && a.picks.every((p, index) => p === b.picks[index]);
}
