import { answeredOptionLetters, answerForPresentation } from "./answer-presentation.ts";
import type { LhMessage } from "./native-messages.ts";
import { toolQuestionKind } from "./pending.ts";
import { displayedOptionLetter, optionBadgeLetter, questionDisplayOptions, type QuestionAnswerData } from "./question-core.ts";
import { projectLessonEvents, type SessionEvidenceEvent as Event } from "./session-evidence.ts";
import { scanSideSegments } from "./side-chat.ts";
import { parseQuestionInput } from "./tool-parts.ts";

const isPose = (event: Event) => event.kind === "question" || event.kind === "problem";
const isAnswer = (event: Event) => event.kind === "answer" || event.kind === "work";
const belongsTo = (event: Event, pose: Event) => event.pose?.messageId === pose.messageId && event.pose.partIndex === pose.partIndex;
const optionText = (label: string, key?: string) => {
	const letter = optionBadgeLetter(key, label);
	return letter ? letter + ". " + label : label;
};
const paragraphs = (items: (string | undefined)[]) => items.filter(item => item?.trim()).join("\n\n");

/** Resolve the physical question, not just the provider's reusable tool ID.
 * Use the recorded display order after submission and the dock's exact order
 * before it. Never serialize the tool arguments or a private draft. */
function questionText(messages: readonly LhMessage[], pose: Event, answer?: Event) {
	const owner = messages[pose.messageIndex];
	const call = owner?.role === "assistant" ? owner.content[pose.partIndex] : undefined;
	const args = call?.type === "toolCall" ? call.arguments : undefined;
	const result = answer && messages[answer.messageIndex];
	const options: string[] = [];
	const display = new Map<number, string>();
	if (pose.kind === "question" && !answer?.dismissed) {
		if (result?.role === "toolResult" && answer?.options?.length) {
			// The evidence projection has matched this result to its native question.
			const saved = result.details as unknown as QuestionAnswerData;
			const letters = answeredOptionLetters(saved, args);
			for (const opt of answerForPresentation(saved, args).options ?? []) {
				if (typeof opt === "string") { options.push(opt); continue; }
				if (!opt?.label) continue;
				const label = optionText(opt.label, letters.get(opt.index));
				options.push(label);
				display.set(opt.index, label);
			}
		} else if (!answer && pose.tool && pose.callId && pose.options?.length) {
			const parsed = parseQuestionInput(pose.tool, args);
			if (parsed && "options" in parsed) {
				const ordered = questionDisplayOptions(parsed.options, toolQuestionKind(pose.tool), parsed.multiSelect === true, pose.callId);
				ordered.options.forEach((opt, i) => options.push(optionText(opt.label, displayedOptionLetter(ordered.optionOrder, i + 1))));
			}
		}
	}
	return {
		body: paragraphs([pose.context, pose.text, options.map(label => "- " + label).join("\n")]),
		choices: answer?.choices?.map(c => (c.index && display.get(c.index)) || optionText(c.label, c.letter)).join("\n"),
	};
}

/** Format only on an explicit copy click. Both the question entry and the
 * entry under its reply can address the same exchange. A follow-up in chat
 * starts a new segment and must not pull the last answer along with it. */
export function lessonExcerpt(messages: readonly LhMessage[], source: string, t: (key: string) => string, visibility: {
	revealed(messageId: string, index: number): boolean;
	explanationOpen(messageId: string, index: number): boolean;
}): string | undefined {
	const events = projectLessonEvents(messages);
	if (!events) return;
	const { byMessage } = scanSideSegments(messages);
	const segment = events.filter(e => byMessage.get(e.messageId) === source);
	const start = messages.findIndex(m => m.id === source);
	if (start < 0 || !segment.length) return;
	const before = events.findLast(e => e.messageIndex < start && (isAnswer(e) || e.kind === "learner_text" || isPose(e)));
	const responseTo = before && isAnswer(before) && !messages.slice(before.messageIndex + 1, start)
		.some(m => m.role === "user" || (m.role === "custom" && m.customType === "practice-next")) ? before : undefined;
	const ownPose = segment.findLast(isPose);
	const pose = ownPose ?? (responseTo && events.find(e => isPose(e) && belongsTo(responseTo, e)));
	const answer = ownPose ? events.findLast(e => isAnswer(e) && belongsTo(e, ownPose)) : responseTo;
	if (!pose || (!answer && pose.kind === "question" && !visibility.revealed(pose.messageId, pose.partIndex))) {
		return paragraphs(segment.filter(e => e.kind === "tutor_text").map(e => e.text)) || undefined;
	}
	const { body, choices } = questionText(messages, pose, answer);
	if (!body) return;
	const lines = ["## " + t("Question"), body];
	if (!answer) return lines.join("\n\n");
	const submitted = answer.dismissed ? t("已跳过") : answer.dontKnow ? t("I don't know")
		: paragraphs([choices, answer.otherText, answer.text]);
	if (submitted) lines.push("## " + t("My answer"), submitted);
	if (answer.dismissed) return lines.join("\n\n");
	const feedback: (string | undefined)[] = [];
	if (pose.tool === "explain" || pose.tool === "recall" || visibility.explanationOpen(pose.messageId, pose.partIndex)) {
		feedback.push(answer.revealText);
	}
	let index = answer.messageIndex;
	for (const event of events.slice(events.indexOf(answer) + 1)) {
		if (isPose(event) || isAnswer(event) || event.kind === "learner_text") break;
		if (messages.slice(index + 1, event.messageIndex + 1).some(m => m.role === "user" ||
			(m.role === "custom" && (m.customType === "practice-next" || m.customType === "problem-dismissed")))) break;
		index = event.messageIndex;
		if (event.kind === "tutor_text") feedback.push(event.text);
		if (event.kind === "outcome" && belongsTo(event, pose) && !event.dismissed) feedback.push(event.text, event.revealText);
	}
	const explanation = paragraphs([...new Set(feedback)]);
	if (explanation) lines.push("## " + t("Tutor feedback"), explanation);
	return lines.join("\n\n");
}
