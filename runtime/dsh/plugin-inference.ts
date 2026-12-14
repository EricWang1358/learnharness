import { BlockAssembler, createAssistantMessage, ReasoningEffortId, type ContentBlock, type GenerateOptions, type ToolCallId, type ToolSchema } from "@deepseek-ai/dsh-llm";
import type { AssistantMessage, AssistantMessageEvent, Message, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { ImageMediaType, PromptContentPart } from "@deepseek-ai/dsh-attachment";
import type { LessonResponse } from "../../src/core/contracts/dsh-classroom.ts";
import type { PluginInferenceOptions } from "../../src/core/plugins.ts";

type DshStream = (options: GenerateOptions) => AsyncIterable<Parameters<BlockAssembler["push"]>[0]>;

function textOf(content: string | readonly ContentBlock[] | undefined) {
	return typeof content === "string" ? content : (content ?? []).flatMap(block => block.type === "text" ? [block.text] : []).join("");
}

function toolKey(id: string, name: string | undefined) {
	return `${id}\u0000${name ?? ""}`;
}

async function dshMessage(message: Message, attachments: { admitPromptContent(parts: readonly PromptContentPart[]): Promise<ContentBlock[]> }): Promise<GenerateOptions["messages"][number]> {
	if (message.role === "assistant") {
		return createAssistantMessage({
			source: { provider: message.provider, model: message.model },
			content: message.content.flatMap((block): ContentBlock[] => {
				if (block.type === "text") return [{ type: "text", text: block.text }];
				if (block.type !== "toolCall") return [];
				return [{ type: "tool-call", id: toolKey(block.id, block.name) as ToolCallId, name: block.name, arguments: JSON.stringify(block.arguments) }];
			}),
		});
	}
	if (message.role === "toolResult") throw new Error("Plugin inference does not accept tool-result history");
	const content: PromptContentPart[] = typeof message.content === "string" ? [{ type: "text", text: message.content }]
		: message.content.map(block => block.type === "text" ? { type: "text", text: block.text } : { type: "image", data: block.data, mediaType: block.mimeType as ImageMediaType });
	return { role: "user", content: await attachments.admitPromptContent(content) };
}

/** Keep the public plugin event protocol while DSH owns provider routing and retries. */
export async function* streamPluginInference(
	stream: DshStream,
	attachments: { admitPromptContent(parts: readonly PromptContentPart[]): Promise<ContentBlock[]> },
	input: {
		provider: string;
		model: string;
		reasoningEffort?: string;
		signal: AbortSignal;
		systemPrompt?: string;
		messages: readonly Message[];
		tools?: readonly ToolSchema[];
		options: PluginInferenceOptions;
	},
): AsyncGenerator<AssistantMessageEvent> {
	const assembler = new BlockAssembler();
	const output = (): AssistantMessage => {
		const blocks = assembler.blocks().flatMap((block): AssistantMessage["content"] => {
			if (block.type === "text") return [{ type: "text", text: block.text }];
			if (block.type === "reasoning") return [{ type: "thinking", thinking: block.text }];
			if (block.type !== "tool-call") return [];
			let args: ToolCall["arguments"] = {};
			try { args = JSON.parse(block.arguments); } catch { /* The event stream owns malformed argument diagnostics. */ }
			return [{ type: "toolCall", id: block.id, name: block.name, arguments: args }];
		});
		const usage = dshUsage(assembler.usage ?? { inputTokens: 0, outputTokens: 0 });
		const finish = assembler.finish;
		return {
			...createIdentity(input.provider, input.model), role: "assistant", content: blocks, timestamp: Date.now(), usage,
			stopReason: finish.kind === "max-tokens" ? "length" : finish.kind === "tool-calls" ? "toolUse"
				: finish.kind === "aborted" || input.signal.aborted ? "aborted" : finish.kind === "error" ? "error" : "stop",
			...(finish.kind === "error" ? { errorMessage: finish.failure.message } : {}),
		};
	};
	let tool: ToolCall | undefined;
	yield { type: "start", partial: output() };
	let open: { type: "text" | "thinking" | "tool"; index: number; text: string; id?: string; name?: string } | undefined;
	const close = (): AssistantMessageEvent | undefined => {
		if (!open) return;
		const current = open;
		const event = current.type === "text"
			? { type: "text_end" as const, contentIndex: current.index, content: current.text, partial: output() }
				: current.type === "thinking"
				? { type: "thinking_end" as const, contentIndex: current.index, content: current.text, partial: output() }
					: tool ? { type: "toolcall_end" as const, contentIndex: current.index, toolCall: tool, partial: output() } : undefined;
		open = undefined;
		tool = undefined;
		return event;
	};
	try {
		for await (const chunk of stream({
			provider: input.provider, model: input.model,
			...(input.reasoningEffort ? { reasoningEffort: ReasoningEffortId(input.reasoningEffort) } : {}),
			messages: await Promise.all(input.messages.map(message => dshMessage(message, attachments))), system: input.systemPrompt,
			tools: input.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })),
			...(input.options.temperature === undefined ? {} : { temperature: input.options.temperature }),
			...(input.options.maxTokens === undefined ? {} : { maxTokens: input.options.maxTokens }),
			signal: input.signal,
		})) {
			assembler.push(chunk);
			if (chunk.type === "block-start") {
				const prior = close();
				if (prior) yield prior;
				const event = chunk.blockType === "text"
					? { type: "text_start" as const, contentIndex: chunk.index, partial: output() }
					: chunk.blockType === "reasoning"
						? { type: "thinking_start" as const, contentIndex: chunk.index, partial: output() }
						: { type: "toolcall_start" as const, contentIndex: chunk.index, partial: output() };
				yield event;
				open = { type: chunk.blockType === "text" ? "text" : chunk.blockType === "reasoning" ? "thinking" : "tool", index: chunk.index, text: "" };
			} else if ((chunk.type === "text-delta" || chunk.type === "reasoning-delta") && open) {
				open.text += chunk.text;
				yield chunk.type === "text-delta"
					? { type: "text_delta", contentIndex: chunk.index, delta: chunk.text, partial: output() }
					: { type: "thinking_delta", contentIndex: chunk.index, delta: chunk.text, partial: output() };
			} else if ((chunk.type === "tool-call-delta") && open) {
				open.id ??= chunk.id;
				open.name ??= chunk.name;
				open.text += chunk.argumentsDelta;
				yield { type: "toolcall_delta", contentIndex: chunk.index, delta: chunk.argumentsDelta, partial: output() };
			} else if (chunk.type === "block-end") {
				if (chunk.block.type === "tool-call") {
					const parsed = parseArguments(chunk.block.arguments);
					tool = { type: "toolCall", id: (open?.id ?? chunk.block.id) as string, name: open?.name ?? chunk.block.name, arguments: parsed.arguments,
						...(parsed.error ? { argumentsError: parsed.error } : {}) };
				}
				const event = close();
				if (event) yield event;
			}
		}
		const event = close();
		if (event) yield event;
		const final = output();
		if (final.stopReason === "error") yield { type: "error", reason: "error", error: final };
		else if (final.stopReason === "aborted") yield { type: "error", reason: "aborted", error: final };
		else yield { type: "done", reason: final.stopReason as "stop" | "length" | "toolUse", message: final };
	} catch (error) {
		const final: AssistantMessage = {
			...createIdentity(input.provider, input.model), role: "assistant", content: [], timestamp: Date.now(), usage: zeroUsage(),
			stopReason: input.signal.aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : "Plugin inference transport failed",
		};
		yield { type: "error", reason: final.stopReason === "aborted" ? "aborted" : "error", error: final };
	}
}

export function dshUsage(usage: { inputTokens: number; outputTokens: number; totalTokens?: number;
	cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }): Usage {
	const totalTokens = usage.totalTokens ?? usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
	return {
		input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens ?? 0, cacheWrite: usage.cacheWriteTokens ?? 0,
		...(usage.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens }), totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function textUsage(usage: LessonResponse["usage"]): Usage {
	return usage ? dshUsage(usage) : zeroUsage();
}

function zeroUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function parseArguments(value: string): { arguments: ToolCall["arguments"]; error?: string } {
	try {
		const parsed: unknown = JSON.parse(value);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { arguments: parsed as ToolCall["arguments"] };
		return { arguments: {}, error: "Tool arguments must be a JSON object" };
	} catch {
		return { arguments: {}, error: "Tool arguments were not valid JSON" };
	}
}

function createIdentity(provider: string, model: string) {
	return { api: "dsh" as AssistantMessage["api"], provider, model };
}
