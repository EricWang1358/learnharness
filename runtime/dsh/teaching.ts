import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";

export interface TeachingTool extends ToolSchema {
	execute(callId: string, input: unknown, signal: AbortSignal): Promise<{ text: string; waitForAnswer?: boolean }>;
}

export interface Question {
	seq: number;
	callId: string;
	name: string;
	input: unknown;
}

export interface Answer {
	seq: number;
	text: string;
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
				properties: { text: { type: "string" }, waitForAnswer: { type: "boolean" } },
				required: ["text", "waitForAnswer"],
			},
			render(_args, value) {
				return [{ type: "text", text: (value as { text: string }).text }];
			},
			presentationMeta(_args, value) {
				return (value as { waitForAnswer: boolean }).waitForAnswer ? pendingMarker : null;
			},
		},
		async execute(input, exec) {
			const { text, waitForAnswer = false } = await tool.execute(exec.callId, input, exec.signal);
			if (waitForAnswer) exec.concludeTurn();
			return { text, waitForAnswer };
		},
	};
}

/** Only committed results open questions. Provider call IDs can repeat even inside one lesson. */
export class QuestionLog {
	private offset = SessionLogOffset(0);
	private readonly calls = new Map<number, SessionEvent<"tool/call">["data"]>();
	private readonly pending = new Map<number, Question>();

	async sync(session: Session) {
		for (const event of await session.readEvents(this.offset)) {
			this.apply(event);
			this.offset = SessionLogOffset(event.seq + 1);
		}
	}

	private apply(event: SessionEvent) {
		if (event.type === "tool/call") this.calls.set(event.seq, event.data);
		if (event.type === "tool/result") {
			const seq = event.sourceEventSeqs?.[0];
			if (seq === undefined) return;
			const call = this.calls.get(seq);
			this.calls.delete(seq);
			if (event.data.message.isError || event.data.meta !== pendingMarker) return;
			if (!call || call.callId !== event.data.message.toolCallId) throw new Error("Missing question call");
			this.pending.set(seq, { seq, callId: call.callId, name: call.name, input: JSON.parse(call.arguments) });
		}
		if (event.type === "user/message" && event.data.source.kind === "learnharness-answer") {
			for (const seq of event.data.source.questions) this.pending.delete(seq);
		}
	}

	get questions() {
		return structuredClone([...this.pending.values()]);
	}

	check(answers?: readonly Answer[]) {
		const ids = [...this.pending.keys()];
		if (!answers && !ids.length) return;
		if (!ids.length || answers?.length !== ids.length || ids.some((id, i) => id !== answers[i]?.seq)) {
			throw new Error("Input does not match the pending questions");
		}
	}
}
