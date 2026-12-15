import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { runProfile } from "@deepseek-ai/dsh/profile-boot";
import { loadLayeredEnv } from "@deepseek-ai/dsh-app-boot";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { AgentHandle, AgentSetup, ModelSelection } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type { PromptContentPart } from "@deepseek-ai/dsh-attachment";
import { BlockAssembler, createAssistantMessage, createUserMessage, type ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset, SessionSeq, type SessionId, type TurnEndReason } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-store";
import type {} from "@deepseek-ai/dsh-session-query";
import { PERSONA_PREFIX_SECTION } from "@deepseek-ai/dsh-system-prompt";
import type {} from "@deepseek-ai/dsh-web-app";
import type { Answer, LessonOpenMode, LessonPart, LessonPrompt, LessonResult, StreamUpdate, TextRequest, TextResult } from "../../src/core/contracts/dsh-classroom.ts";
import { QuestionLog, teachingTool, type TeachingTool } from "./teaching.ts";
import { streamPluginInference } from "./plugin-inference.ts";
import { runManagedAgent, type ManagedRun } from "./managed-agent.ts";

type Stream = (event: StreamUpdate) => void;
type NativeTurn = (sessionId: string, busy: boolean, result?: LessonResult) => void;
interface LessonInput {
	parts: readonly LessonPart[];
	inputId?: string;
	sideUpdates?: LessonPrompt["sideUpdates"];
	answers?: readonly Answer[];
}

interface Lesson {
	tools?: readonly TeachingTool[];
	sessionId: string;
	instructions: string;
	model: ModelSelection;
}

/** Run once in the Node process that owns DSH_HOME and its shutdown hooks. */
export async function startHost(onNativeTurn?: NativeTurn) {
	const { ctx, shutdown } = await runProfile({
		environment: loadLayeredEnv("dsh"),
		profile: "web",
		args: ["--host", "127.0.0.1", "--port", "0", "--no-open"],
		patchFiles: [join(import.meta.dirname, "host.patch.yml")],
	});
	const lessons = new Map<SessionId, Promise<ActiveLesson>>();
	let closing: Promise<void> | undefined;

	async function resolveSelection(model: ModelSelection) {
		// LearnHarness stores "off" even for a model without reasoning controls.
		// Such DSH routes require the field to be absent. Other selections must validate exactly.
		if (model.reasoningEffort === "off") {
			const info = await ctx.llm.resolveModelInfo(model.provider, model.model);
			if (!info.reasoning) return { provider: model.provider, model: model.model };
		}
		return model;
	}

	async function generate(input: Omit<TextRequest, "model">, model: ModelSelection, signal: AbortSignal, delta: (text: string) => void): Promise<TextResult> {
		if (closing) throw new Error("DSH host is closing");
		const selection = await ctx.llm.resolveCallConfig(await resolveSelection(model), signal);
		const messages = input.turns.map(({ role, text }) => {
			const content = [{ type: "text" as const, text }];
			if (role === "user") return { role, content };
			return createAssistantMessage({ content, source: { provider: model.provider, model: model.model } });
		});
		const assembler = new BlockAssembler();
		for await (const chunk of ctx.llm.stream({
			...selection, messages, system: input.instructions, signal, sessionId: brandString<SessionId>(input.sessionId),
		})) {
			assembler.push(chunk);
			if (chunk.type === "text-delta") delta(chunk.text);
		}
		const { finish, usage } = assembler;
		const outcome = signal.aborted || finish.kind === "aborted" ? "aborted"
			: finish.kind === "stop" || finish.kind === "max-tokens" ? "done" : "error";
		const blocks = outcome === "done" ? assembler.blocks() : assembler.interruptedBlocks();
		const text = blocks.map(block => block.type === "text" ? block.text : "").join("");
		return { text, outcome, usage };
	}

	async function activate(lesson: Lesson, sessionId: SessionId, mode: LessonOpenMode) {
		// Pin the cut before model resolution or disk access can race a parent reply.
		const parent = typeof mode === "object"
			? await lessons.get(brandString<SessionId>(mode.forkFrom)) : undefined;
		const cut = parent?.forkPoint();
		if (typeof mode === "object" && !cut) throw new Error("No active lesson to fork");
		const selection = await resolveSelection(lesson.model);
		const agentOptions = await ctx.llm.resolveCallConfig(selection);
		const preset = mode === false ? (await ctx.agentPresets.resolve()).id : cut?.preset;
		const setup: AgentSetup = async (scope, agent) => {
			await ctx.agentPresets.mount(scope, ctx.agentPresets.presetForSession(agent.session) ?? preset);
			scope.systemPrompt.section({
				name: PERSONA_PREFIX_SECTION,
				order: scope.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
				text: lesson.instructions,
				interpolate: false,
			});
			for (const tool of lesson.tools ?? []) {
				if (scope.tools.get(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
				scope.tools.register(teachingTool(tool));
			}
			agent.model.select(selection);
			// DSH forks inherit queued prompts. They belong to the original course only.
			if (cut && (agent.inbox.nextTurn.length || agent.inbox.nextStep.length)) agent.inbox.clear();
		};
		async function acquire() {
			if (cut) {
				using source = await ctx.sessionQuery.observeSession(cut.id);
				const data = await source.data.fork(sessionId, { at: cut.at, meta: { agentPreset: preset } });
				return ctx.agents.createFromData(data, { mode: "create", agentOptions, setup });
			}
			if (mode === true) return ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
			return ctx.agents.create({
				sessionId, agentOptions, setup,
				meta: { cwd: await realpath(process.cwd()), agentPreset: preset },
			});
		}
		const handle = await acquire();
		try {
			await ctx.sessions.flush(handle.agent.session);
			const log = new QuestionLog(handle.agent.ctx.get("attachments"));
			await log.sync(handle.agent.session);
			return new ActiveLesson(handle, log, () => lessons.delete(sessionId), onNativeTurn);
		} catch (error) {
			await handle.dispose();
			throw error;
		}
	}

	async function openLesson(lesson: Lesson, mode: LessonOpenMode = false) {
		const sessionId = brandString<SessionId>(lesson.sessionId);
		if (closing) throw new Error("DSH host is closing");
		if (lessons.has(sessionId) || ctx.agents.get(sessionId)) throw new Error("Lesson is already active");
		const pending = activate(lesson, sessionId, mode);
		lessons.set(sessionId, pending);
		try {
			return await pending;
		} catch (error) {
			lessons.delete(sessionId);
			throw error;
		}
	}

	async function drain() {
		// Wait for every owned writer, including lessons still opening.
		const results = await Promise.allSettled([...lessons.values()].map(async pending => (await pending).close()));
		const failures = results.filter(result => result.status === "rejected");
		await shutdown.shutdown(failures.length ? 1 : 0);
		if (failures.length) throw new AggregateError(failures.map(result => result.reason), "DSH shutdown failed");
	}
	return {
		ctx, openLesson, generate,
		async managedAgent(input: Parameters<typeof runManagedAgent>[1], model: ModelSelection, run: ManagedRun) {
			return runManagedAgent(ctx, input, await resolveSelection(model), run);
		},
		async *pluginStream(input: Parameters<typeof streamPluginInference>[2], model: ModelSelection) {
			const attachments = ctx.get("attachments");
			if (!attachments) throw new Error("This DSH profile has no attachment store");
			const selection = await resolveSelection(model);
			yield* streamPluginInference(options => ctx.llm.stream(options), attachments, { ...input, reasoningEffort: selection.reasoningEffort });
		},
		close: () => closing ??= drain(),
	};
}

async function promptContent(handle: AgentHandle, parts: readonly LessonPart[]): Promise<ContentBlock[]> {
	const attachments = handle.agent.ctx.get("attachments");
	if (!attachments) throw new Error("This DSH profile has no attachment store");
	return attachments.admitPromptContent(parts.map((part): PromptContentPart => {
		if (part.type === "text") return { type: "text", text: part.text };
		const { data, mimeType } = part;
		if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp" && mimeType !== "image/gif") {
			throw new Error("Unsupported image format");
		}
		return { type: "image", data, mediaType: mimeType };
	}));
}

class ActiveLesson {
	private readonly handle: AgentHandle;
	private readonly released: () => void;
	private closing?: Promise<void>;
	private pending?: Promise<string>;
	private beforeInput?: SessionSeq;
	private nativeWrites = Promise.resolve();
	private nativeCut?: SessionSeq;
	private classroomTurn?: number;
	private settled?: LessonResult;
	private cancelled = false;
	private readonly log: QuestionLog;

	constructor(handle: AgentHandle, log: QuestionLog, released: () => void, onNativeTurn?: NativeTurn) {
		this.handle = handle;
		this.log = log;
		this.released = released;
		const { agent } = handle;
		// A native composer bypasses submit(). Capture its cut before the inbox
		// insertion so a branch never replays the still-unclaimed user message.
		agent.ctx.on("session/event", (session, event) => {
			if (session !== agent.session || this.closing) return;
			if (event.type === "agent/inbox/spliced" && event.data.inserted.some(m => m.source.kind === "user")
				&& !this.pending && this.nativeCut === undefined && event.seq > 0) {
				this.nativeCut = SessionSeq(event.seq - 1);
				onNativeTurn?.(session.id, true);
			}
			const claimed = event.type === "user/message" && event.data.source.kind === "user" && "rpcId" in event.data.source;
			if (event.type !== "turn/end" && !claimed) return;
			if (event.type === "turn/end") {
				const queued = agent.inbox.nextTurn.length > 0;
				const native = event.data.turn !== this.classroomTurn && this.nativeCut !== undefined;
				this.nativeCut = queued ? event.seq : undefined;
				if (!native) {
					if (queued) onNativeTurn?.(session.id, true);
					return;
				}
			} else if (this.nativeCut === undefined) {
				return; // Steering within the active classroom turn settles with its receipt.
			}
			const pending = this.pending;
			this.nativeWrites = this.nativeWrites.then(async () => {
				await pending?.catch(() => undefined);
				await agent.ctx.sessions.flush(session);
				await log.sync(session, SessionLogOffset(event.seq + 1));
				const result = log.result("");
				if (!claimed || result.skippedOwnerId) onNativeTurn?.(session.id, claimed || this.nativeCut !== undefined, result);
			}).catch(() => onNativeTurn?.(session.id, this.nativeCut !== undefined));
		});
	}

	get questions() {
		return this.log.batch.questions;
	}

	forkPoint() {
		const { session } = this.handle.agent;
		const at = this.beforeInput ?? this.nativeCut;
		if (this.closing || at === undefined) throw new Error("Lesson is not generating");
		return { id: session.id, at, preset: session.header.agentPreset };
	}

	result(text: string, recovering = false) {
		return !recovering && this.settled ? this.settled : this.log.result(text, recovering);
	}

	cancel() {
		if (!this.pending) return;
		this.cancelled = true;
		if (this.handle.agent.status === "running") this.handle.agent.cancel({ kind: "user" });
	}

	prompt(input: string | LessonPrompt, stream?: Stream, answers?: readonly Answer[]) {
		const { text, graphContext, images, inputId, sideUpdates } = typeof input === "string" ? { text: input } : input;
		const parts = answers?.flatMap(answer => answer.content) ?? [];
		if (graphContext) parts.push({ type: "text", text: graphContext });
		for (const update of sideUpdates ?? []) parts.push({ type: "text", text: update.content });
		if (text) parts.push({ type: "text", text });
		if (images) parts.push(...images);
		return this.submit({ parts, inputId, answers, sideUpdates }, stream);
	}

	answer(answers: readonly Answer[], stream?: Stream, followup?: LessonPrompt) {
		return this.prompt(followup ?? "", stream, structuredClone(answers));
	}

	private async submit(input: LessonInput, stream?: Stream) {
		if (this.closing || this.pending || this.handle.agent.status !== "idle") throw new Error("Lesson is unavailable");
		this.cancelled = false;
		this.settled = undefined;
		this.beforeInput = SessionSeq(this.handle.agent.session.seq - 1);
		this.pending = this.run(input, stream);
		try {
			return await this.pending;
		} finally {
			this.pending = undefined;
			this.classroomTurn = undefined;
			this.beforeInput = undefined;
		}
	}

	private async run({ parts, inputId, answers, sideUpdates }: LessonInput, stream?: Stream) {
		const { agent } = this.handle;
		await this.nativeWrites;
		await this.log.sync(agent.session);
		this.log.check(answers);
		if (this.cancelled) throw new Error("Lesson cancelled");
		const content = await promptContent(this.handle, parts);
		if (this.cancelled) throw new Error("Lesson cancelled");
		if (this.closing || agent.status !== "idle") throw new Error("Lesson is unavailable");
		// The DSH log requires JSON values, including every optional source field.
		const source = answers ? {
			kind: "learnharness-answer" as const,
			questions: answers.map(a => a.seq), answerIds: answers.map(a => a.id),
			...(inputId ? { inputId } : {}),
		} : { kind: "user" as const, ...(inputId ? { learnharnessInputId: inputId } : {}) };
		const message = createUserMessage({
			source: sideUpdates?.length ? { ...source, learnharnessSideUpdates: sideUpdates } : source,
			content,
		});
		let turn: number | undefined;
		let end: TurnEndReason | undefined;
		let through: SessionLogOffset | undefined;
		const queued = Promise.withResolvers<void>();
		const replies: string[] = [];
		const unclaim = agent.ctx.on("agent/inbox/claimed", input => {
			if (input.message.id === message.id) this.classroomTurn = turn = input.turn;
		});
		let attempt: string | undefined;
		const unstream = agent.ctx.on("agent/assistant-stream", payload => {
			if (!stream || payload.agent !== agent || turn === undefined) return;
			const { frame } = payload;
			if (frame.type === "start" && frame.turn === turn) {
				attempt = frame.attemptId;
				stream({ type: "start", attempt });
			} else if (frame.attemptId === attempt && frame.type === "chunk" && frame.chunk.type === "text-delta") {
				stream({ type: "text", attempt, text: frame.chunk.text });
			} else if (frame.attemptId === attempt && frame.type === "end") {
				const committed = frame.outcome.kind === "committed" && frame.outcome.eventType === "assistant/message";
				stream({ type: "end", attempt, committed });
				attempt = undefined;
			}
		});
		const unsubscribe = agent.ctx.on("session/event", (session, event) => {
			if (session !== agent.session || turn === undefined) return;
			if (event.type === "turn/end" && event.data.turn === turn) {
				end = event.data.reason;
				through = SessionLogOffset(event.seq + 1);
				if (agent.inbox.nextTurn.length) queued.resolve();
			}
			if (event.type === "assistant/message" && event.data.turn === turn) {
				for (const block of event.data.message.content) {
					if (block.type === "text") replies.push(block.text);
				}
			}
		});
		try {
			agent.followup(message);
			await Promise.race([agent.whenIdle(), queued.promise]);
			await agent.ctx.sessions.flush(agent.session);
			await this.log.sync(agent.session, through);
			if (end?.kind === "error") throw new Error(`DSH request failed: ${end.error.code}`);
			if (end?.kind !== "completed") throw new Error(`Lesson ended: ${end?.kind ?? "unknown"}`);
			this.log.assertCommitted(turn);
			const text = replies.join("");
			this.settled = this.log.result(text);
			return text;
		} finally {
			unstream();
			unsubscribe();
			unclaim();
		}
	}

	close() {
		return this.closing ??= this.release();
	}

	private async release() {
		const { agent } = this.handle;
		try {
			if (agent.status !== "idle") agent.cancel({ kind: "disposed" });
			await agent.whenIdle();
			await this.pending?.catch(() => undefined);
			await this.nativeWrites;
			await agent.ctx.sessions.flush(agent.session);
		} finally {
			await this.handle.dispose();
			this.released();
		}
	}
}
