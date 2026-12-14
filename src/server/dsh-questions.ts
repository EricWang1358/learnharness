import type { JsonObject } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { Answer, Question } from "../core/contracts/dsh-classroom.ts";
import { isNeutralTailMarker, questionCallsOf, type LhMessage } from "../core/native-messages.ts";
import { QUESTION_TOOLS } from "../core/pending.ts";

/** Restore the dock's question batch only. Never replay this view as model history or as a billable step. */
export function dshQuestionMessage(questions: readonly Question[]): LhMessage {
	const owner = questions[0]?.owner;
	if (!owner) throw new Error("Missing DSH question batch");
	const seen = new Set<string>();
	const message: LhMessage = {
		...owner, role: "assistant", api: "dsh", stopReason: "toolUse",
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: questions.map(({ owner: source, callId, name, input }) => {
			if (source.id !== owner.id || seen.has(callId) || !QUESTION_TOOLS.some(tool => tool === name)) {
				throw new Error("Ambiguous DSH question batch");
			}
			seen.add(callId);
			if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid DSH question arguments");
			return { type: "toolCall", id: callId, name, arguments: input as JsonObject };
		}),
	};
	if (questionCallsOf([message]).filter(call => call.status === "answerable").length !== questions.length) throw new Error("Question is not answerable");
	return message;
}

/** Use the compact results already encoded by inputAppends. Bind only to the adjacent batch. */
export function dshAnswers(questions: readonly Question[], messages: readonly LhMessage[]): Answer[] {
	const expected = dshQuestionMessage(questions);
	const index = messages.findLastIndex(message => message.role === "assistant");
	const actual = messages[index];
	if (actual?.role !== "assistant" || actual.id !== expected.id || !isDeepStrictEqual(actual.content, expected.content)) {
		throw new Error("DSH question batch does not match this response");
	}
	const results = messages.slice(index + 1).filter(message => !isNeutralTailMarker(message));
	if (results.length !== questions.length) throw new Error("Incomplete DSH question batch");
	return questions.map(({ seq, callId, name }, i) => {
		const result = results[i];
		if (result?.role !== "toolResult" || result.isError || result.toolName !== name || result.toolCallId !== callId ||
			result.details == null || result.content.length !== 1 || result.content[0]?.type !== "text") {
			throw new Error("Expected the matching graded text answer");
		}
		return { seq, text: result.content[0].text };
	});
}
