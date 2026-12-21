import type { AssistantMessage, JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { Answer, CompletedTool, LessonCall, LessonResponse, LessonResult, Question, QuestionBatch } from "../core/contracts/dsh-classroom.ts";
import type { TurnUsage } from "../core/contracts.ts";
import { isNeutralTailMarker, questionCallsOf, type LhMessage } from "../core/native-messages.ts";
import { ToolCallIdUniquifier, collectToolCallIds } from "./pi/call-ids.ts";
import { resolveCaseMaterial } from "./dsh-case.ts";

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
	return {
		id, timestamp, provider, model, role: "assistant", api: "dsh", content,
		stopReason: calls.length ? "toolUse" : "stop",
		usage: dshUsage(usage),
	};
}

/** A paused reply belongs to the original question in the transcript. Its
 * native response still gets a unique id so repeated recovery is idempotent. */
export function lessonUsage(result: LessonResult, messageId: string): TurnUsage | undefined {
	const first = result.steps[0]?.response;
	const steps = result.steps.flatMap(({ response: { usage } }) => usage ? [{
		inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
		reasoningTokens: usage.reasoningTokens,
	}] : []);
	if (first && steps.length) return { id: first.id, messageId, at: new Date(first.timestamp).toISOString(),
		model: `${first.provider}:${first.model}`, steps };
}

export function dshUsage(usage: LessonResponse["usage"]) {
	const input = usage?.inputTokens ?? 0;
	const output = usage?.outputTokens ?? 0;
	const cacheRead = usage?.cacheReadTokens ?? 0;
	const cacheWrite = usage?.cacheWriteTokens ?? 0;
	return {
		input, output, cacheRead, cacheWrite, ...(usage?.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens }),
		totalTokens: usage?.totalTokens ?? input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Apply deterministic aliases after joining tool results in original block order. */
export function stepMessages(owner: LessonResponse, tools: CompletedTool[], history: readonly LhMessage[], questions: Question[] = []) {
	const raw = dshResponse(owner, [...tools, ...questions]);
	resolveCaseMaterial(raw, history);
	const byId = new Map(tools.map(tool => [tool.callId, tool]));
	const ordered = raw.content.map(block => block.type === "toolCall" ? byId.get(block.id) : undefined);
	const ids = new ToolCallIdUniquifier(collectToolCallIds(history));
	const event = ids.event({ type: "message_start", message: raw });
	if (event.type !== "message_start") throw new Error("Expected assistant snapshot");
	const message = event.message as Assistant;
	const results: (LhMessage & ToolResultMessage)[] = [];
	for (const [i, block] of message.content.entries()) {
		const tool = ordered[i];
		if (!tool || block.type !== "toolCall") continue;
		results.push({
			id: `${owner.id}_${tool.seq}`, timestamp: owner.timestamp, role: "toolResult",
			toolName: tool.name, toolCallId: block.id, content: [{ type: "text", text: tool.text }],
			isError: false, details: tool.details as ToolResultMessage["details"],
		});
	}
	return { message, results };
}

export function questionStep({ questions, companions }: QuestionBatch, history: readonly LhMessage[] = []) {
	const owner = questions[0]?.owner;
	if (!owner) throw new Error("Missing DSH question batch");
	const step = stepMessages(owner, companions, history, questions);
	const calls = questionCallsOf([step.message, ...step.results]);
	if (calls.length !== questions.length || calls.some(call => call.status !== "answerable")) {
		throw new Error("Question is not answerable");
	}
	return { ...step, calls };
}

/** Reconstruct the same assistant and completed siblings on both resume and submission. */
export function reconcileBatch(batch: QuestionBatch, messages: readonly LhMessage[]) {
	const index = messages.findLastIndex(message => message.role === "assistant");
	const { message, results, calls } = questionStep(batch, messages.slice(0, index));
	const tail = messages.slice(index + 1).filter(m => !isNeutralTailMarker(m));
	if (!isDeepStrictEqual(messages[index], message) || !isDeepStrictEqual(tail.slice(0, results.length), results)) {
		throw new Error("DSH question batch does not match this response");
	}
	return { calls, grades: tail.slice(results.length) };
}

/** Use only the compact grading results already encoded by inputAppends. */
export function dshAnswers(batch: QuestionBatch, messages: readonly LhMessage[]): Answer[] {
	const { calls, grades } = reconcileBatch(batch, messages);
	if (grades.length !== batch.questions.length) throw new Error("Incomplete DSH question batch");
	return batch.questions.map(({ seq, name }, i) => {
		const call = calls[i];
		const result = grades[i];
		if (!call || result?.role !== "toolResult" || result.isError || result.toolName !== name || result.toolCallId !== call.toolCallId ||
			result.details == null || result.content[0]?.type !== "text") {
			throw new Error("Expected the matching graded answer");
		}
		return { id: result.id, seq, content: result.content };
	});
}
