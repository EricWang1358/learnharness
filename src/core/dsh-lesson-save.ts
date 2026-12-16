import { hasUnresolvedQuestion, probeHandoffOwed, type LhMessage } from "./native-messages.ts";

/** This is a private classroom action, not a flag on general text or a
 * model tool argument. The renderer cannot supply a path or note contents. */
export type LessonSave = { type: "save-markdown"; courseId: string; replyId: string; requestId: string };

export function isLessonSave(value: unknown, courseId: string): value is LessonSave {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
	const input = value as Partial<LessonSave>;
	return Object.keys(input).length === 4 && ["type", "courseId", "replyId", "requestId"].every(key => Object.hasOwn(input, key)) &&
		input.type === "save-markdown" && input.courseId === courseId && typeof input.replyId === "string" &&
		input.replyId.length > 0 && input.replyId.length <= 256 &&
		typeof input.requestId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(input.requestId);
}

export function currentLessonReply(messages: readonly LhMessage[], replyId: string) {
	const last = messages.at(-1);
	return last?.role === "assistant" && last.api === "dsh" && last.stopReason === "stop" && last.id === replyId &&
		messages.some(message => message.role === "user" && message.dshInput) &&
		!hasUnresolvedQuestion(messages) && !probeHandoffOwed(messages);
}
