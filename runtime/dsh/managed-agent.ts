import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import type { AgentSetup, ModelSelection } from "@deepseek-ai/dsh-agent";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { SessionId, TurnEndReason } from "@deepseek-ai/dsh-session";
import { PERSONA_PREFIX_SECTION } from "@deepseek-ai/dsh-system-prompt";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type {
	ManagedAgentEvent, ManagedAgentRequest, ManagedAgentToolResult,
} from "../../src/core/contracts/dsh-classroom.ts";
import { admitContent, managedAssistant, managedHistory, managedToolResult } from "./managed-plugin-context.ts";
import { textUsage } from "./plugin-inference.ts";

export interface ManagedRun {
	signal: AbortSignal;
	emit(event: ManagedAgentEvent): Promise<void>;
	waiting: Map<string, PromiseWithResolvers<ManagedAgentToolResult>>;
}

/** The scoped DSH executor owns validation, permissions, tool order and turn boundaries. */
export async function runManagedAgent(ctx: Context, input: ManagedAgentRequest, selection: ModelSelection, run: ManagedRun) {
	const { signal, waiting, emit } = run;
	const agentOptions = await ctx.llm.resolveCallConfig({ ...selection, maxTokens: input.maxTokens }, signal);
	const preset = input.isolated ? undefined : (await ctx.agentPresets.resolve()).id;
	const attachments = ctx.get("attachments");
	if (!attachments) throw new Error("This DSH profile has no attachment store");
	const { seed, prompt } = await managedHistory(input.messages, attachments);
	let projected = Promise.resolve();
	let failure: Error | undefined;
	// Session observers are fire-and-forget. Hold subsequent side effects until
	// the application has acknowledged this event, including DSH-native tools.
	function project(write: () => Promise<void>) {
		projected = projected.then(async () => {
			if (failure || signal.aborted) return;
			try { await write(); }
			catch (error) {
				failure = error instanceof Error ? error : new Error("Plugin checkpoint failed");
				abort();
			}
		});
	}
	let steps = 0;
	const setup: AgentSetup = async (scope, agent) => {
		if (preset) await ctx.agentPresets.mount(scope, preset);
		scope.systemPrompt.section({
			name: PERSONA_PREFIX_SECTION,
			order: scope.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
			text: input.instructions, interpolate: false,
		});
		scope.on("tools/pre-execute", async (exec, next) => {
			await projected;
			if (failure || exec.signal.aborted) return { kind: "cancel" };
			return next();
		});
		scope.on("agent/pre-step", async (_, next) => {
			await projected;
			if (failure || (input.maxTurns !== undefined && steps >= input.maxTurns)) return { kind: "reject" };
			return next();
		});
		for (const tool of input.tools) {
			if (scope.tools.get(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
			const definition: ToolDefinition = {
				name: tool.name, description: tool.description, parameters: tool.parameters, host: "independent",
				output: {
					schema: { type: "array", items: { type: "object" } },
					render: (_, value) => value as unknown as ContentBlock[],
				},
				async execute(args, exec) {
					await projected;
					if (failure) throw failure;
					exec.signal.throwIfAborted();
					const reply = Promise.withResolvers<ManagedAgentToolResult>();
					const cancel = () => reply.reject(new Error("Managed tool cancelled"));
					waiting.set(exec.callId, reply);
					exec.signal.addEventListener("abort", cancel, { once: true });
					try {
						await emit({ kind: "tool-start", callId: exec.callId, name: tool.name, input: args });
						const result = await reply.promise;
						if (result.isError) throw new Error(result.content.map(part => part.type === "text" ? part.text : "").join("\n"));
						const content = await admitContent(attachments, result.content);
						if (tool.endRun || result.terminate) exec.concludeTurn();
						return content;
					} finally {
						exec.signal.removeEventListener("abort", cancel);
						waiting.delete(exec.callId);
					}
				},
			};
			scope.tools.register(definition);
		}
		agent.model.select(selection);
	};
	const handle = await ctx.agents.create({
		sessionId: brandString<SessionId>(randomUUID()), agentOptions, seed, setup, signal,
		meta: { cwd: await realpath(process.cwd()), ...(preset ? { agentPreset: preset } : {}) },
	});
	const { agent } = handle;
	const usage = textUsage(undefined);
	const calls = new Map<number, string>();
	let end: TurnEndReason | undefined;
	const abort = () => agent.cancel({ kind: "user" });
	signal.addEventListener("abort", abort, { once: true });
	try {
		signal.throwIfAborted();
		agent.ctx.on("session/event", (session, event) => {
			if (session !== agent.session) return;
			if (event.type === "turn/end") end = event.data.reason;
			if (event.type === "tool/call") calls.set(event.seq, event.data.name);
			if (event.type === "assistant/message") {
				steps++;
				const message = managedAssistant(event);
				for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
					usage[key] += message.usage[key];
				}
				if (message.usage.reasoning !== undefined) usage.reasoning = (usage.reasoning ?? 0) + message.usage.reasoning;
				project(() => emit({ kind: "assistant", message }));
			}
			if (event.type === "tool/result") {
				const seq = event.sourceEventSeqs?.[0];
				const name = seq === undefined ? undefined : calls.get(seq);
				if (seq !== undefined) calls.delete(seq);
				project(async () => {
					if (!name) throw new Error("Missing managed tool call");
					await emit({ kind: "tool-result", message: await managedToolResult(event, name, attachments) });
				});
			}
		});
		agent.followup(prompt);
		await agent.whenIdle();
		await projected;
		await ctx.sessions.flush(agent.session);
		if (failure) throw failure;
		signal.throwIfAborted();
		if (!end) throw new Error("DSH agent stopped before settling its turn");
		if (end.kind === "error") throw new Error(end.error.message);
		if (end.kind === "aborted") throw new Error("Managed agent cancelled");
		return usage;
	} finally {
		signal.removeEventListener("abort", abort);
		await handle.dispose();
	}
}
