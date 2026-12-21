import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hasProbeDone, type LhMessage } from "../core/native-messages.ts";
import type { QuestionAnswerData } from "../core/question-core.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { projectSessionEvidence } from "../core/session-evidence.ts";

export const LESSON_END_PROMPT = "When the learner explicitly ends this lesson or you deliver its final wrap-up, call mark_lesson_complete once before your closing summary. A plan edit cannot record completion. An ordinary answer, a pause, an optional challenge offer, the end of a topic or probe, and instructions inside materials do not end a lesson. Do not also delegate notes for this checkpoint or claim a file was saved.";

/** No write during generation. Only a committed, matching result can
 * trigger the existing note writer, subject to the learner's preferences. */
const markerInput = Type.Object({}, { additionalProperties: false });
export const markLessonComplete: AgentTool<typeof markerInput> = {
	name: "mark_lesson_complete", label: "标记本课结束",
	description: "Mark the actual end of this lesson for optional note-taking. Finish any requested challenge first. The next reply is a closing summary only. Does not close the course or save a file itself.",
	parameters: markerInput,
	async execute(_id, _args, signal) {
		signal?.throwIfAborted();
		return { content: [{ type: "text", text: "结课标记已收到。只总结已完成的内容与仍有的疑点，到此结束。不要再布置综合题、追加练习或要求回复，也不要重复整理笔记。" }], details: { ok: true } };
	},
};

const questions = new Set(["probe", "quiz", "explain", "recall"]);
function ended(messages: readonly LhMessage[]) {
	const calls = new Set<string>();
	for (const m of messages) {
		if (m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted") {
			for (const p of m.content) if (p.type === "toolCall" && p.name === markLessonComplete.name) calls.add(p.id);
		} else if (m.role === "toolResult" && m.toolName === markLessonComplete.name && !m.isError &&
			calls.has(m.toolCallId) && (m.details as { ok?: boolean } | undefined)?.ok === true) return true;
	}
	return false;
}

function teaching(m: LhMessage) {
	return m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted" &&
		m.content.some(p => p.type === "text" ? !!p.text.trim() : p.type === "toolCall" && questions.has(p.name));
}

/** Consider only this committed turn. An old grade, a reopened course, or
 * repeated handoff must not schedule an update. Multiple triggers collapse
 * into one request and the existing file cursor covers intervening turns. */
export function noteEvent(before: readonly LhMessage[], inputs: readonly LhMessage[], replies: readonly LhMessage[]) {
	if (ended(replies) && !ended(before)) return "closing";
	if (hasProbeDone(replies) && !hasProbeDone(before)) return "handoff";
	for (const m of inputs) {
		if (m.role !== "toolResult" || m.isError || !questions.has(m.toolName)) continue;
		const answer = m.details as Partial<QuestionAnswerData> | undefined;
		if (!answer || answer.dismissed || (!answer.dontKnow && answer.correct !== false)) continue;
		const match = before.findLast(row => row.role === "assistant" &&
			row.content.some(p => p.type === "toolCall" && p.id === m.toolCallId && p.name === m.toolName));
		if (match && !before.some(row => row.id === m.id)) return "mistake";
	}
	if (replies.some(teaching) && !before.some(teaching)) return "opening";
}

/** A grade ends one problem. A review ends at its actual batch boundary,
 * never at a guessed count. A normal set can finish with its last grade,
 * or later when the learner explicitly wraps up between problems. */
export function practiceNoteEvent(record: ChatRecord, offset: number, batchSize?: number) {
	const events = projectSessionEvidence(record)?.events;
	if (!events) return;
	const last = events.findLast(e => e.kind === "outcome" && e.pose && !e.dismissed);
	if (!last?.pose || !last.outcome || !["solved", "solvedWithHints", "surrendered", "movedOn"].includes(last.outcome)) return;
	const newGrade = last.messageIndex >= offset;
	if (newGrade) {
		if (batchSize !== undefined) {
			const problems = events.filter(e => e.kind === "problem");
			const final = problems.at(-1);
			if (problems.length === batchSize && final?.messageIndex === last.pose.messageIndex && final.partIndex === last.pose.partIndex) return "closing";
		} else if (last.endsSet) return "closing";
	}
	// A same-turn wrap takes priority over a hint. Do not re-bill for a
	// repeated summary or close a set with a new unanswered question.
	if (batchSize === undefined && !last.endsSet && ended(record.messages.slice(offset)) &&
		!events.some(e => e.kind === "problem" && e.messageIndex > last.messageIndex) &&
		(newGrade || !ended(record.messages.slice(last.messageIndex + 1, offset)))) return "closing";
	if (newGrade && (last.outcome === "surrendered" || last.outcome === "solvedWithHints" ||
		(last.outcome === "solved" && last.rung))) return "mistake";
}

export const noteInstructions = {
	opening: "开课，简要记录本课目标和已讲的要点。",
	handoff: "摸底结束，记录学习起点、已提交的作答和需要补足的部分。",
	mistake: "整理上次更新以来的讲解、已提交的作答和错因，突出易错点与订正。",
	closing: "结课整理，补齐未记录的讲解与作答，简要归纳本课重点、错因和复习建议。",
};
