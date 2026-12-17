import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { PRACTICE_CONCLUDE_TOOL, PRACTICE_PROBLEM_TOOL, practiceProblemForCall, type LhMessage } from "../core/native-messages.ts";
import { projectSessionEvidence } from "../core/session-evidence.ts";
import { sessionMarkdown } from "../core/session-markdown.ts";

function hasRepeatedToolId(messages: readonly LhMessage[]): boolean {
	const seen = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
			if (seen.has(block.id)) return true;
			seen.add(block.id);
		}
	}
	return false;
}

/** Main-session download only. Older providers can repeat IDs across turns;
 * a repeated ID is not authority to borrow some other problem's solution. */
export function learnerRecordMarkdown(record: ChatRecord): string {
	const messages = record.messages;
	let committed: Map<ToolResultMessage, string> | undefined;
	if (messages.some(message => message.role === "toolResult" && message.toolName === PRACTICE_CONCLUDE_TOOL)
		&& hasRepeatedToolId(messages)) {
		committed = new Map();
		for (const event of projectSessionEvidence({ ...record, sideChats: [] })?.events ?? []) {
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
