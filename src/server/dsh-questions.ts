import type { AssistantMessage, JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { Answer, CompletedTool, LessonCall, LessonResponse, Question } from "../core/contracts/dsh-classroom.ts";
import { isNeutralTailMarker, questionCallsOf, type LhMessage } from "../core/native-messages.ts";
import { ToolCallIdUniquifier, collectToolCallIds } from "./pi/call-ids.ts";

type Assistant = LhMessage & AssistantMessage;

export function dshResponse(owner: LessonResponse, calls: readonly LessonCall[] = []): Assistant {
	const { id, timestamp, provider, model, usage } = owner;
	const content: Assistant["content"] = [];
	const byId = new Map(calls.map(call => [call.callId, call]));
	if (byId.size !== calls.length) throw new Error("Ambiguous DSH call batch");
	for (const part of owner.parts) {
		if (part.type === "text") content.push({ type: "text", text: part.text });
		if (part.type === "reasoning") content.push({ type: "thinking", thinking: part.text });
		if (part.type !== "call") continue;
		const call = byId.get(part.callId);
		if (!call) continue;
		const { input, name, callId } = call;
		if (call.owner.id !== id || !input || typeof input !== "object" || Array.isArray(input)) {
			throw new Error("Invalid DSH tool occurrence");
		}
		content.push({ type: "toolCall", name, id: callId, arguments: input as JsonObject });
		byId.delete(callId);
	}
	if (byId.size) throw new Error("Unmatched DSH tool result");
	const input = usage?.inputTokens ?? 0;
	const output = usage?.outputTokens ?? 0;
	const cacheRead = usage?.cacheReadTokens ?? 0;
	const cacheWrite = usage?.cacheWriteTokens ?? 0;
	return {
		id, timestamp, provider, model, role: "assistant", api: "dsh", content,
		stopReason: calls.length ? "toolUse" : "stop",
		usage: {
			input, output, cacheRead, cacheWrite, ...(usage?.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens }),
			totalTokens: usage?.totalTokens ?? input + output + cacheRead + cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

export function dshQuestionMessage(questions: readonly Question[]): Assistant {
	const owner = questions[0]?.owner;
	if (!owner) throw new Error("Missing DSH question batch");
	const message = dshResponse(owner, questions);
	if (questionCallsOf([message]).filter(call => call.status === "answerable").length !== questions.length) {
		throw new Error("Question is not answerable");
	}
	return message;
}

/** Apply the same deterministic aliases on live display and answer reconciliation. */
export function questionForHistory(question: Assistant, history: readonly LhMessage[]): Assistant {
	const ids = new ToolCallIdUniquifier(collectToolCallIds(history));
	const event = ids.event({ type: "message_start", message: question });
	if (event.type !== "message_start") throw new Error("Expected question snapshot");
	return event.message as Assistant;
}

export function stepMessages(owner: LessonResponse, tools: CompletedTool[], history: readonly LhMessage[]): LhMessage[] {
	const message = questionForHistory(dshResponse(owner, tools), history);
	if (!message.content.length) return [];
	const results = message.content.filter(block => block.type === "toolCall").map((block, i): LhMessage => {
		const tool = tools[i]!;
		return {
			id: `${owner.id}_${tool.seq}`, timestamp: owner.timestamp, role: "toolResult",
			toolName: tool.name, toolCallId: block.id, content: [{ type: "text", text: tool.text }],
			isError: false, details: tool.details as ToolResultMessage["details"],
		};
	});
	return [message, ...results];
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
	const calls = expected.content.filter(block => block.type === "toolCall");
	return questions.map(({ seq, name }, i) => {
		const block = calls[i];
		const result = results[i];
		if (block?.type !== "toolCall" || result?.role !== "toolResult" || result.isError || result.toolName !== name || result.toolCallId !== block.id ||
			result.details == null || result.content.length !== 1 || result.content[0]?.type !== "text") {
			throw new Error("Expected the matching graded text answer");
		}
		return { seq, text: result.content[0].text };
	});
}
