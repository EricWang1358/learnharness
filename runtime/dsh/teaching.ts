import type { Answer, NativeInputFile, NativeInputImage, Question, TeachingResult, LessonResponse, LessonResult, LessonStep } from "../../src/core/contracts/dsh-classroom.ts";
import type { AttachmentStore, FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";

export interface TeachingTool extends ToolSchema {
	execute(callId: string, input: unknown, signal: AbortSignal): Promise<TeachingResult>;
}

declare module "@deepseek-ai/dsh-llm" {
	interface MessageSourceMap {
		"learnharness-answer": { kind: "learnharness-answer"; questions: number[]; answerIds?: string[]; inputId?: string };
	}
}

const pendingMarker = "learnharness:pending-question";

/** The native RPC resolves same-session upload receipts before recording this
 * block. Keep its admitted display metadata without opening the stored file
 * or crossing IPC with its storage identifier or path. */
function nativeFile(ref: FileAttachmentRef | null | undefined): NativeInputFile | undefined {
	if (ref === null || typeof ref !== "object") return;
	const { attachmentId, name, bytes } = ref;
	if (typeof attachmentId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(attachmentId)
		|| typeof name !== "string" || !name
		|| name === "." || name === ".." || /[\\/<>:"|?*]/u.test(name) || Buffer.byteLength(name) > 255
		|| !Number.isSafeInteger(bytes) || bytes < 0) return;
	return { name: name.replace(/[\p{Bidi_Control}\p{Cc}\p{Zl}\p{Zp}]/gu, "�"), bytes };
}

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
	private turn?: number;
	private steps: LessonStep[] = [];
	private receipt?: LessonResult["receipt"];
	private skippedOwnerId?: string;
	private sideUpdates?: LessonResult["sideUpdates"];
	private nativeInputs: NonNullable<LessonResult["nativeInputs"]> = [];
	private committed = false;
	private readonly attachments?: Pick<AttachmentStore, "readImage">;

	constructor(attachments?: Pick<AttachmentStore, "readImage">) {
		this.attachments = attachments;
	}

	async sync(session: Pick<Session, "readEvents">, through?: SessionLogOffset) {
		for (const event of await session.readEvents(this.offset, through)) {
			if (event.seq < this.offset) continue;
			this.apply(event, await this.nativeImages(event));
			this.offset = SessionLogOffset(event.seq + 1);
		}
	}

	private async nativeImages(event: SessionEvent) {
		if (event.type !== "user/message" || event.data.source.kind !== "user" || !("rpcId" in event.data.source)) return;
		const blocks = event.data.content.filter(block => block.type === "image");
		if (!blocks.length) return;
		if (!this.attachments) throw new Error("This DSH profile has no attachment store");
		const images: NativeInputImage[] = [];
		for (const block of blocks) {
			const stored = await this.attachments.readImage(block.attachment);
			images.push({ type: "image", data: Buffer.from(stored.data).toString("base64"), mimeType: stored.ref.mediaType });
		}
		return images;
	}

	private apply(event: SessionEvent, images?: NativeInputImage[]) {
		if (event.type === "turn/start") {
			this.turn = event.data.turn;
			this.steps = [];
			this.nativeInputs = [];
			this.receipt = undefined;
			this.skippedOwnerId = undefined;
			this.sideUpdates = undefined;
			this.committed = false;
		}
		if (event.type === "turn/end" && this.turn === event.data.turn) {
			this.committed = event.data.reason.kind === "completed";
		}
		if (event.type === "assistant/message") {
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
			if (turn === this.turn) this.steps.push({ response: this.lastResponse.owner, tools: [] });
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
				const step = this.steps.at(-1);
				if (step?.response === entry.owner) step.tools.push(tool);
				return;
			}
			this.pending.set(seq, entry);
		}
		if (event.type !== "user/message") return;
		const { source } = event.data;
		if ("learnharnessSideUpdates" in source && Array.isArray(source.learnharnessSideUpdates)) {
			this.sideUpdates = source.learnharnessSideUpdates;
		}
		if (source.kind === "user") {
			if ("rpcId" in source) {
				const pending = this.pending.values().next().value;
				if (pending) {
					this.skippedOwnerId = pending.owner.id;
					this.pending.clear();
				}
				const text = event.data.content.map(block => block.type === "text" ? block.text : "").join("");
				const files = event.data.content.flatMap(block => {
					const file = block.type === "file" ? nativeFile(block.attachment) : undefined;
					return file ? [file] : [];
				});
				if (text || images?.length || files.length) this.nativeInputs.push({
					id: event.data.id, text,
					...(images?.length ? { images } : {}),
					...(files.length ? { files } : {}),
					timestamp: event.time, beforeStep: this.steps.length,
				});
			}
			if ("learnharnessInputId" in source && typeof source.learnharnessInputId === "string") {
				this.receipt = { inputId: source.learnharnessInputId };
			}
		} else if (source.kind === "learnharness-answer") {
			const { questions, answerIds, inputId } = source;
			const ownerId = this.pending.get(questions[0]!)?.owner.id;
			if (ownerId && answerIds?.length === questions.length) this.receipt = inputId ? { inputId } : { ownerId, answerIds };
			for (const seq of questions) this.pending.delete(seq);
		}
	}

	get batch() {
		const questions = [...this.pending.values()].sort((a, b) => a.seq - b.seq);
		const owner = questions[0]?.owner;
		if (owner && (this.lastResponse?.owner !== owner || questions.some(q => q.owner !== owner))) {
			throw new Error("Question batch spans multiple responses");
		}
		return structuredClone({ questions, companions: owner ? this.steps.at(-1)?.tools ?? [] : [] });
	}

	/** Only the final, fully committed turn can repair a missing application write. */
	result(text: string, recovering = false): LessonResult {
		const receipt = this.committed ? this.receipt : undefined;
		const nativeInputs = this.committed && this.nativeInputs.length ? this.nativeInputs : undefined;
		const steps = this.committed && (!recovering || receipt || nativeInputs) ? this.steps : [];
		return {
			text, batch: this.batch, steps, receipt, nativeInputs, skippedOwnerId: this.skippedOwnerId,
			sideUpdates: this.committed ? this.sideUpdates : undefined,
		};
	}

	assertCommitted(turn: number | undefined) {
		if (!this.committed || turn === undefined || turn !== this.turn) throw new Error("DSH turn changed during settlement");
	}

	check(answers?: readonly Answer[]) {
		const ids = [...this.pending.keys()].sort((a, b) => a - b);
		if (!answers && !ids.length) return;
		if (!ids.length || answers?.length !== ids.length || ids.some((id, i) => id !== answers[i]?.seq)) {
			throw new Error("Input does not match the pending questions");
		}
	}
}
