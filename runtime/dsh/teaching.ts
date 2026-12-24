import type { Answer, DshAnswerReceipt, DshModelFailure, NativeInputFile, NativeInputImage, Question, TeachingResult, LessonResponse, LessonResult, LessonStep } from "../../src/core/contracts/dsh-classroom.ts";
import type { AttachmentStore, FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { LLM_FAILURE_CODES, type LlmFailure, type ToolSchema } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset, type Session, type SessionEvent, type UserMessage } from "@deepseek-ai/dsh-session";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";

export interface TeachingTool extends ToolSchema {
	execute(callId: string, input: unknown, signal: AbortSignal): Promise<TeachingResult>;
}

declare module "@deepseek-ai/dsh-llm" {
	interface MessageSourceMap {
		"learnharness-answer": { kind: "learnharness-answer"; questions: number[]; answerIds?: string[]; inputId?: string };
		"learnharness-retry": { kind: "learnharness-retry"; answerId: string };
	}
}

export const pendingMarker = "learnharness:pending-question";
export const childNotice = (kind: string) => kind === "agent-message" || kind === "subagent-settled";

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

/** A check follows visible teaching. A model repairing invalid quiz arguments
 * sometimes assumes its private reasoning already reached the learner. Ask
 * once for the missing prose, then allow the question without a reading gate. */
export class LessonExplanation {
	private spoken = false;
	private requested = false;
	start() { this.spoken = this.requested = false; }
	observe(text: string) { if (text.trim()) this.spoken = true; }
	beforeQuestion(name: string, input: unknown) {
		if (this.spoken || this.requested || (name !== "quiz" && name !== "explain") ||
			(input as { type?: unknown } | null)?.type !== "check") return;
		this.requested = true;
		throw new Error("The check has not been shown. No visible lesson text was delivered in this turn. " +
			"Write a short explanation of the teaching step in your normal response text, then call the same check with all required fields. Do not give away its answer.");
	}
}

export function teachingTool(tool: TeachingTool, lesson?: LessonExplanation): ToolDefinition {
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
			if (waitForAnswer) lesson?.beforeQuestion(tool.name, input);
			if (waitForAnswer || conclude) exec.concludeTurn();
			return { text, waitForAnswer, detailsJson };
		},
	};
}

/** An upstream exception may contain the whole request. Keep only bounded
 * facts in both the live error and the recoverable answer receipt. */
export function modelFailure(error: LlmFailure): DshModelFailure {
	const code = Object.hasOwn(LLM_FAILURE_CODES, error.code) || /^HTTP_[45]\d\d$/.test(error.code) ? error.code : "UNKNOWN";
	const status = error.status ?? (code.startsWith("HTTP_") ? Number(code.slice(5)) : undefined);
	const invalidKey = (code === "AUTH" || status === 401) && /\binvalid[ _-]api[ _-]key\b/i.test(error.message);
	return {
		code,
		...(status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599 && { status }),
		...(invalidKey && { reason: "invalid_api_key" as const }),
	};
}

interface FailedAnswer {
	receipt: DshAnswerReceipt;
	failure: DshModelFailure;
	route?: { provider: string; model: string };
	steps: LessonStep[];
	sideUpdates: LessonResult["sideUpdates"];
}

/** Only committed results open questions. Provider call IDs can repeat even inside one lesson. */
export class QuestionLog {
	private offset = SessionLogOffset(0);
	private lastResponse?: { turn: number; step: number; owner: Question["owner"] };
	private readonly calls = new Map<number, SessionEvent<"tool/call">["data"]>();
	private readonly pending = new Map<number, Question>();
	// Keep the owning step itself, including any sibling results delivered
	// after the question. Creator turns replace this.steps but never this step.
	private pendingStep?: LessonStep;
	private suspended?: LessonStep;
	private suspendedOwnerId?: string;
	// Practice problems use a completed tool receipt instead of a pending
	// question batch. Only the most recent unclosed receipt can be parked.
	private practiceOwnerId?: string;
	private previous?: Pick<LessonResult, "steps" | "receipt" | "suspendedOwnerId" | "sideUpdates">;
	private parked = false;
	private readonly notices = new Map<string, UserMessage>();
	private turn?: number;
	private steps: LessonStep[] = [];
	private receipt?: LessonResult["receipt"];
	private route?: FailedAnswer["route"];
	private failed?: FailedAnswer;
	private priorFailure?: FailedAnswer;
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
		if (event.type === "request/context") {
			const { provider, model } = event.data;
			this.route = { provider, model };
		}
		if (event.type === "turn/start") {
			this.priorFailure = this.failed;
			this.failed = undefined;
			this.previous = this.committed && this.pending.size ? {
				steps: this.steps, receipt: this.receipt, suspendedOwnerId: this.suspendedOwnerId, sideUpdates: this.sideUpdates,
			} : undefined;
			this.parked = false;
			this.turn = event.data.turn;
			this.steps = [];
			this.nativeInputs = [];
			this.receipt = undefined;
			this.skippedOwnerId = undefined;
			this.suspendedOwnerId = undefined;
			this.sideUpdates = undefined;
			this.committed = false;
		}
		if (this.pending.size && event.type === "agent/inbox/spliced" && event.data.target === "next-step") {
			for (const m of event.data.inserted) {
				if (!childNotice(m.source.kind) || !("learnharnessParked" in m.source) || m.source.learnharnessParked !== true) continue;
				this.parked = true;
				this.notices.set(m.id, m);
			}
		}
		if (event.type === "step/start") this.previous = undefined;
		if (event.type === "turn/end" && this.turn === event.data.turn) {
			this.committed = event.data.reason.kind === "completed";
			// DSH has already projected the answer (including attachments) into
			// the session. Only its failed reply may be resumed. A stop, new
			// native input or another pending question invalidates this target.
			if (event.data.reason.kind === "error" && this.receipt && "ownerId" in this.receipt &&
				!this.nativeInputs.length && !this.pending.size) {
				const failure = { ...modelFailure(event.data.reason.error), at: event.time, retryAnswerId: this.receipt.answerIds.at(-1) };
				this.failed = { receipt: this.receipt, failure,
					route: this.route, steps: this.steps, sideUpdates: this.sideUpdates };
			}
			this.priorFailure = undefined;
			// DSH records a no-model wake when the only input was parked for
			// the next learner turn. Preserve the last genuine recovery receipt.
			if (this.committed && this.previous && this.parked && !this.steps.length && !this.receipt) {
				this.steps = this.previous.steps;
				this.receipt = this.previous.receipt;
				this.suspendedOwnerId = this.previous.suspendedOwnerId;
				this.sideUpdates = this.previous.sideUpdates;
			}
			this.previous = undefined;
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
				if (tool.details?.practiceArgs) {
					if (call.name === "problem") this.practiceOwnerId = response.owner.id;
					if (call.name === "conclude") this.practiceOwnerId = undefined;
				}
				const step = this.steps.at(-1);
				if (step?.response === entry.owner) step.tools.push(tool);
				return;
			}
			this.pendingStep = this.steps.at(-1);
			this.pending.set(seq, entry);
		}
		if (event.type !== "user/message") return;
		this.notices.delete(event.data.id);
		const { source } = event.data;
		if ("learnharnessSideUpdates" in source && Array.isArray(source.learnharnessSideUpdates)) {
			this.sideUpdates = source.learnharnessSideUpdates;
		}
		if (source.kind === "user") {
			if ("learnharnessSuspendedOwnerId" in source && typeof source.learnharnessSuspendedOwnerId === "string" &&
				!("rpcId" in source) && "learnharnessInputId" in source && typeof source.learnharnessInputId === "string") {
				this.check(undefined, source.learnharnessSuspendedOwnerId);
				this.suspended = this.pendingStep;
				this.suspendedOwnerId = source.learnharnessSuspendedOwnerId;
			}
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
		} else if (source.kind === "learnharness-retry") {
			const prior = this.priorFailure;
			if (!prior || prior.receipt.answerIds.at(-1) !== source.answerId) throw new Error("DSH answer receipt changed");
			this.receipt = prior.receipt;
			this.sideUpdates = prior.sideUpdates;
			this.steps = [...prior.steps];
		} else if (source.kind === "learnharness-answer") {
			const { questions, answerIds, inputId } = source;
			const ownerId = this.pending.get(questions[0]!)?.owner.id;
			if (ownerId && answerIds?.length === questions.length) this.receipt = inputId ? { inputId } : { ownerId, answerIds };
			for (const seq of questions) this.pending.delete(seq);
		}
		if (!this.pending.size) {
			this.notices.clear();
			this.suspended = undefined;
			this.pendingStep = undefined;
		}
	}

	// Disposal cancels DSH's local queue. Restore only our unconsumed child
	// reports from the session log, never learner messages or tool requests.
	childReports() {
		return Array.from(this.notices.values());
	}

	get failedAnswer() {
		return this.failed;
	}

	get batch() {
		const questions = [...this.pending.values()].sort((a, b) => a.seq - b.seq);
		const owner = questions[0]?.owner;
		if (owner && ((this.lastResponse?.owner !== owner && this.suspended?.response !== owner) || questions.some(q => q.owner !== owner))) {
			throw new Error("Question batch spans multiple responses");
		}
		return structuredClone({ questions, companions: owner ? this.pendingStep?.tools ?? [] : [],
			...(!owner && this.practiceOwnerId && { practiceOwnerId: this.practiceOwnerId }) });
	}

	/** Only the final, fully committed turn can repair a missing application write. */
	result(text: string, recovering = false): LessonResult {
		const receipt = this.committed ? this.receipt : undefined;
		const nativeInputs = this.committed && this.nativeInputs.length ? this.nativeInputs : undefined;
		const steps = this.committed && (!recovering || receipt || nativeInputs) ? this.steps : [];
		return {
			text, batch: this.batch, steps, receipt, nativeInputs, skippedOwnerId: this.skippedOwnerId,
			...(this.committed && this.suspendedOwnerId && { suspendedOwnerId: this.suspendedOwnerId,
				...(this.suspendedOwnerId === this.practiceOwnerId && !this.pending.size && { suspendedPractice: true as const }) }),
			sideUpdates: this.committed ? this.sideUpdates : undefined,
		};
	}

	assertCommitted(turn: number | undefined) {
		if (!this.committed || turn === undefined || turn !== this.turn) throw new Error("DSH turn changed during settlement");
	}

	check(answers?: readonly Answer[], suspendedOwnerId?: string) {
		if (suspendedOwnerId !== undefined) {
			if (!answers && !this.pending.size && suspendedOwnerId && suspendedOwnerId === this.practiceOwnerId) return;
			if (answers || !suspendedOwnerId || !this.pending.size || this.pendingStep?.response.id !== suspendedOwnerId ||
				[...this.pending.values()].some(q => q.owner !== this.pendingStep?.response)) throw new Error("Question no longer pending");
			return;
		}
		const ids = [...this.pending.keys()].sort((a, b) => a - b);
		if (!answers && !ids.length) return;
		if (!ids.length || answers?.length !== ids.length || ids.some((id, i) => id !== answers[i]?.seq)) {
			throw new Error("Input does not match the pending questions");
		}
	}
}
