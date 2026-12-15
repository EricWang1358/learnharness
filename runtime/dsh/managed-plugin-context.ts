import type { AttachmentStore, ImageMediaType, PromptContentPart } from "@deepseek-ai/dsh-attachment";
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ContentBlock, type ToolCallId } from "@deepseek-ai/dsh-llm";
import { SessionSeq, type SessionEvent } from "@deepseek-ai/dsh-session";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ManagedAgentToolResult } from "../../src/core/contracts/dsh-classroom.ts";
import { parseArguments, textUsage } from "./plugin-inference.ts";

export function admitContent(attachments: AttachmentStore, content: string | ManagedAgentToolResult["content"]) {
	const parts: PromptContentPart[] = typeof content === "string" ? [{ type: "text", text: content }]
		: content.map(block => block.type === "text" ? { type: "text", text: block.text }
			: { type: "image", mediaType: block.mimeType as ImageMediaType, data: block.data });
	return attachments.admitPromptContent(parts);
}

/** Replay model history only. A completed tool call is an event, never an invocation. */
export async function managedHistory(messages: readonly Message[], attachments: AttachmentStore) {
	const seed: SessionEvent[] = [];
	const tail = messages.at(-1);
	if (!tail || tail.role === "assistant") throw new Error("Missing managed agent input");
	const history = tail.role === "user" ? messages.slice(0, -1) : messages;
	let turn = 0;
	let step = 0;
	const calls = new Map<string, number>();
	for (const item of history) {
		const stamp = { seq: SessionSeq(seed.length), time: item.timestamp, surfaceOp: "append" as const };
		if (item.role === "user") {
			turn++;
			step = 0;
			const content = await admitContent(attachments, item.content);
			seed.push({ ...stamp, type: "user/message", data: createUserMessage({ source: { kind: "user" }, content }) });
		} else if (item.role === "assistant") {
			step++;
			const content = item.content.flatMap((block): ContentBlock[] => {
				if (block.type === "text") return [{ type: "text", text: block.text }];
				if (block.type === "thinking") return [{ type: "reasoning", text: block.thinking }];
				return [{ type: "tool-call", id: block.id as ToolCallId, name: block.name, arguments: JSON.stringify(block.arguments) }];
			});
			const message = createAssistantMessage({ source: { provider: item.provider, model: item.model }, content });
			seed.push({ ...stamp, type: "assistant/message", data: { turn, step, message, stream: [] } });
			for (const block of content) {
				if (block.type !== "tool-call") continue;
				calls.set(block.id, seed.length);
				seed.push({ type: "tool/call", seq: SessionSeq(seed.length), time: item.timestamp,
					data: { turn, step, callId: block.id, name: block.name, arguments: block.arguments } });
			}
		} else if (item.role === "toolResult") {
			const source = calls.get(item.toolCallId);
			if (source === undefined) throw new Error("Unpaired plugin tool result");
			calls.delete(item.toolCallId);
			const content = await admitContent(attachments, item.content);
			const message = createToolResultMessage({ callId: item.toolCallId as ToolCallId, content, isError: item.isError });
			seed.push({ ...stamp, type: "tool/result", sourceEventSeqs: [SessionSeq(source)], data: { turn, step, message } });
		}
	}
	const content = tail.role === "user" ? await admitContent(attachments, tail.content) : [];
	return { seed, prompt: createUserMessage({ source: { kind: "user" }, content }) };
}

export function managedAssistant(event: SessionEvent<"assistant/message">): AssistantMessage {
	const { message, usage, interrupted } = event.data;
	const content = message.content.flatMap((block): AssistantMessage["content"] => {
		if (block.type === "text") return [{ type: "text", text: block.text }];
		if (block.type === "reasoning") return [{ type: "thinking", thinking: block.text }];
		if (block.type !== "tool-call") return [];
		const args = parseArguments(block.arguments);
		return [{ type: "toolCall", id: block.id, name: block.name, arguments: args.arguments,
			...(args.error ? { argumentsError: args.error } : {}) }];
	});
	return {
		role: "assistant", api: "dsh" as AssistantMessage["api"],
		provider: message.source.provider, model: message.source.model,
		content, usage: textUsage(usage), timestamp: event.time,
		stopReason: interrupted ? "aborted" : content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
	};
}

export async function managedToolResult(event: SessionEvent<"tool/result">, name: string, attachments: AttachmentStore): Promise<ToolResultMessage> {
	const { message } = event.data;
	const content: ToolResultMessage["content"] = [];
	for (const block of message.content) {
		if (block.type === "text") content.push({ type: "text", text: block.text });
		if (block.type === "image") {
			const image = await attachments.readImage(block.attachment);
			content.push({ type: "image", data: Buffer.from(image.data).toString("base64"), mimeType: image.ref.mediaType });
		}
	}
	return {
		role: "toolResult", toolCallId: message.toolCallId, toolName: name, content,
		isError: message.isError === true, timestamp: event.time,
	};
}
