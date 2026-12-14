import type { AssistantMessage, JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { Answer, CompletedTool, Question } from "../core/contracts/dsh-classroom.ts";
import { isNeutralTailMarker, questionCallsOf, type LhMessage } from "../core/native-messages.ts";
import { ToolCallIdUniquifier, collectToolCallIds } from "./pi/call-ids.ts";
import { QUESTION_TOOLS } from "../core/pending.ts";

type Assistant = LhMessage & AssistantMessage;

export function dshResponse(owner: Question["owner"]): Assistant {
	return {
		...owner, role: "assistant", api: "dsh", stopReason: "stop", content: [],
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** Restore the dock's question batch only. Never replay this view as model history or as a billable step. */
export function dshQuestionMessage(questions: readonly Question[]): Assistant {
	const owner = questions[0]?.owner;
	if (!owner) throw new Error("Missing DSH question batch");
	const seen = new Set<string>();
	const message: Assistant = {
		...dshResponse(owner), stopReason: "toolUse",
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

/** Apply the same deterministic aliases on live display and answer reconciliation. */
export function questionForHistory(question: Assistant, history: readonly LhMessage[]): Assistant {
	const ids = new ToolCallIdUniquifier(collectToolCallIds(history));
	const event = ids.event({ type: "message_start", message: question });
	if (event.type !== "message_start") throw new Error("Expected question snapshot");
	return event.message as Assistant;
}

export function toolMessages(tool: CompletedTool, history: readonly LhMessage[]): LhMessage[] {
	const call = questionForHistory({
		...dshResponse(tool.owner), stopReason: "toolUse",
		content: [{ type: "toolCall", name: tool.name, id: tool.callId, arguments: tool.input as JsonObject }],
	}, history);
	const block = call.content[0];
	if (block?.type !== "toolCall") throw new Error("Missing committed tool call");
	return [call, {
		id: `${tool.owner.id}_${tool.seq}`, timestamp: tool.owner.timestamp, role: "toolResult",
		toolName: tool.name, toolCallId: block.id, content: [{ type: "text", text: tool.text }],
		isError: false, details: tool.details as ToolResultMessage["details"],
	}];
}

/** Use the compact results already encoded by inputAppends. Bind only to the adjacent batch. */
export function dshAnswers(questions: readonly Question[], messages: readonly LhMessage[]): Answer[] {
	const index = messages.findLastIndex(message => message.role === "assistant");
	const expected = questionForHistory(dshQuestionMessage(questions), messages.slice(0, index));
	const actual = messages[index];
	if (actual?.role !== "assistant" || actual.id !== expected.id || !isDeepStrictEqual(actual.content, expected.content)) {
		throw new Error("DSH question batch does not match this response");
	}
	const results = messages.slice(index + 1).filter(message => !isNeutralTailMarker(message));
	if (results.length !== questions.length) throw new Error("Incomplete DSH question batch");
	return questions.map(({ seq, name }, i) => {
		const block = expected.content[i];
		const result = results[i];
		if (block?.type !== "toolCall" || result?.role !== "toolResult" || result.isError || result.toolName !== name || result.toolCallId !== block.id ||
			result.details == null || result.content.length !== 1 || result.content[0]?.type !== "text") {
			throw new Error("Expected the matching graded text answer");
		}
		return { seq, text: result.content[0].text };
	});
}
