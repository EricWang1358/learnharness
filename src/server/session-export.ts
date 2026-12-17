import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { PRACTICE_CONCLUDE_TOOL, PRACTICE_PROBLEM_TOOL, practiceProblemForCall, type LhMessage } from "../core/native-messages.ts";
import { projectSessionEvidence } from "../core/session-evidence.ts";
import { sessionMarkdown } from "../core/session-markdown.ts";

/** Older providers sometimes used one ID for both a conclusion and the next
 * problem in the same batch. Their result names still distinguish them.
 * Alias just the conclusion in a download-only copy, retaining source positions. */
function practiceExportMessages(messages: ChatRecord["messages"]) {
	const ids = new Set<string>();
	let repeated = false;
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
			if (ids.has(block.id)) repeated = true;
			ids.add(block.id);
		}
	}
	if (!repeated) return messages;
	for (const message of messages) if (message.role === "toolResult") ids.add(message.toolCallId);
	const aliases = new Map<string, string>();
	let serial = 0;
	return messages.map((message): LhMessage => {
		if (message.role === "toolResult" && message.toolName === PRACTICE_CONCLUDE_TOOL) {
			const alias = aliases.get(message.toolCallId);
			return alias ? { ...message, toolCallId: alias } : message;
		}
		if (message.role !== "assistant") return message;
		aliases.clear();
		// Preserve legacy prose without invalidating the entire evidence projection.
		if (typeof message.content === "string") return { ...message, content: [{ type: "text", text: message.content }] };
		if (!Array.isArray(message.content)) return message;
		const problems = new Set<string>();
		for (const part of message.content) {
			if (part?.type === "toolCall" && part.name === PRACTICE_PROBLEM_TOOL) problems.add(part.id);
		}
		if (!problems.size) return message;
		const content = message.content.map(part => {
			if (part?.type !== "toolCall" || part.name !== PRACTICE_CONCLUDE_TOOL || !problems.has(part.id)) return part;
			if (!aliases.has(part.id)) {
				let alias: string;
				do { alias = `export-conclude-${serial++}`; } while (ids.has(alias));
				aliases.set(part.id, alias);
			}
			return { ...part, id: aliases.get(part.id)! };
		});
		return aliases.size ? { ...message, content } : message;
	});
}

/** Main-session download only. Older providers can repeat IDs across turns;
 * a repeated ID is not authority to borrow some other problem's solution. */
export function learnerRecordMarkdown(record: ChatRecord): string {
	const messages = record.messages.some(message => message.role === "toolResult" && message.toolName === PRACTICE_CONCLUDE_TOOL)
		? practiceExportMessages(record.messages) : record.messages;
	let committed: Map<ToolResultMessage, string> | undefined;
	if (messages !== record.messages) {
		committed = new Map();
		for (const event of projectSessionEvidence({ ...record, messages, sideChats: [] })?.events ?? []) {
			if (event.kind !== "outcome" || event.tool !== PRACTICE_CONCLUDE_TOOL || event.dismissed || !event.pose) continue;
			const result = messages[event.messageIndex];
			const owner = messages[event.pose.messageIndex];
			if (result?.role !== "toolResult" || owner?.role !== "assistant") continue;
			const block = owner.content[event.pose.partIndex];
			if (block?.type !== "toolCall") continue;
			const input = block.name === PRACTICE_PROBLEM_TOOL ? block.arguments
				: practiceProblemForCall(messages, { messageId: owner.id, contentIndex: event.pose.partIndex, toolCallId: block.id, toolName: block.name })?.input;
			const modelSolution = input && typeof input === "object" && "modelSolution" in input ? input.modelSolution : undefined;
			if (typeof modelSolution === "string") committed.set(result, modelSolution);
		}
	}
	return sessionMarkdown(messages, { title: record.title, anchors: false, learnerRecord: true, createdAt: record.createdAt }, committed);
}
