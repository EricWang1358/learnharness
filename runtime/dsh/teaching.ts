import type { Answer, Question, TeachingResult, CompletedTool, LessonResponse, StreamUpdate } from "../../src/core/contracts/dsh-classroom.ts";
import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";

export interface TeachingTool extends ToolSchema {
	execute(callId: string, input: unknown, signal: AbortSignal): Promise<TeachingResult>;
}

declare module "@deepseek-ai/dsh-llm" {
	interface MessageSourceMap {
		"learnharness-answer": { kind: "learnharness-answer"; questions: number[] };
	}
}

const pendingMarker = "learnharness:pending-question";

export function teachingTool(tool: TeachingTool): ToolDefinition {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		host: "independent",
		output: {
			schema: {
				type: "object", additionalProperties: false,
				properties: { text: { type: "string" }, waitForAnswer: { type: "boolean" }, detailsJson: { type: "string" } },
				required: ["text", "waitForAnswer"],
			},
			render(_args, value) {
				return [{ type: "text", text: (value as { text: string }).text }];
			},
			presentationMeta(_args, value) {
				const output = value as unknown as TeachingResult;
				return output.waitForAnswer ? pendingMarker : { learnharnessResult: output.detailsJson ?? "null" };
			},
		},
		async execute(input, exec) {
			const { text, waitForAnswer = false, conclude, detailsJson = "null" } = await tool.execute(exec.callId, input, exec.signal);
			if (waitForAnswer || conclude) exec.concludeTurn();
			return { text, waitForAnswer, detailsJson };
		},
	};
}

/** Only committed results open questions. Provider call IDs can repeat even inside one lesson. */
export class QuestionLog {
	private offset = SessionLogOffset(0);
	private lastResponse?: { turn: number; step: number; owner: Question["owner"] };
	private readonly calls = new Map<number, SessionEvent<"tool/call">["data"]>();
	private readonly pending = new Map<number, Question>();
	private readonly completed: CompletedTool[] = [];

	async sync(session: Session, stream?: (update: StreamUpdate) => void) {
		for (const event of await session.readEvents(this.offset)) {
			const tool = this.apply(event);
			if (tool) stream?.({ type: "tool", tool });
			if (event.type === "assistant/message" && this.lastResponse) stream?.({ type: "response", response: this.lastResponse.owner });
			this.offset = SessionLogOffset(event.seq + 1);
		}
	}

	private apply(event: SessionEvent): CompletedTool | undefined {
		if (event.type === "assistant/message") {
			this.completed.length = 0;
			const { turn, step, message } = event.data;
			const { provider, model } = message.source;
			const parts: LessonResponse["parts"] = [];
			for (const block of message.content) {
				if (block.type === "text" || block.type === "reasoning") parts.push({ type: block.type, text: block.text });
				if (block.type === "tool-call") parts.push({ type: "call", callId: block.id });
			}
			this.lastResponse = {
				turn, step, owner: { id: message.id, timestamp: event.time, provider, model, parts, usage: event.data.usage },
			};
		}
		if (event.type === "tool/call") this.calls.set(event.seq, event.data);
		if (event.type === "tool/result") {
			const seq = event.sourceEventSeqs?.[0];
			if (seq === undefined) return;
			const call = this.calls.get(seq);
			this.calls.delete(seq);
			const { meta, message } = event.data;
			if (message.isError) return;
			const result = meta && typeof meta === "object" && "learnharnessResult" in meta ? meta.learnharnessResult : null;
			if (meta !== pendingMarker && typeof result !== "string") return;
			if (!call || call.callId !== event.data.message.toolCallId) throw new Error("Missing question call");
			const response = this.lastResponse;
			if (!response || response.turn !== call.turn || response.step !== call.step) throw new Error("Missing question owner");
			const entry = { owner: response.owner, seq, callId: call.callId, name: call.name, input: JSON.parse(call.arguments) };
			if (typeof result === "string") {
				const text = message.content.map(block => block.type === "text" ? block.text : "").join("\n");
				const tool = { ...entry, text, details: JSON.parse(result) };
				this.completed.push(tool);
				return tool;
			}
			this.pending.set(seq, entry);
		}
		if (event.type === "user/message" && event.data.source.kind === "learnharness-answer") {
			for (const seq of event.data.source.questions) this.pending.delete(seq);
		}
	}

	get batch() {
		const questions = [...this.pending.values()].sort((a, b) => a.seq - b.seq);
		const owner = questions[0]?.owner;
		if (owner && (this.lastResponse?.owner !== owner || questions.some(q => q.owner !== owner))) {
			throw new Error("Question batch spans multiple responses");
		}
		return structuredClone({ questions, companions: owner ? this.completed : [] });
	}

	check(answers?: readonly Answer[]) {
		const ids = [...this.pending.keys()].sort((a, b) => a - b);
		if (!answers && !ids.length) return;
		if (!ids.length || answers?.length !== ids.length || ids.some((id, i) => id !== answers[i]?.seq)) {
			throw new Error("Input does not match the pending questions");
		}
	}
}
