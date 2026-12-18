import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER } from "./contracts/antigravity.ts";
import {
	nativePoseBlocked, PRACTICE_CONCLUDE_TOOL, PRACTICE_PROBLEM_TOOL, type LhMessage,
} from "./native-messages.ts";
import { readPluginProblemSnapshot } from "./plugin-problems.ts";
import { readPluginQuestionCancellation, readPluginQuestionMessageAnnotation } from "./plugin-questions.ts";
import type { LiveTurnState } from "./view.ts";

export interface PracticeCardOccurrence { useLive: boolean; canReveal?: true; input?: Record<string, unknown> }
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function isNativePracticeTool(name: string): boolean {
	return name === PRACTICE_PROBLEM_TOOL || name === PRACTICE_CONCLUDE_TOOL;
}

/** Modern unique IDs keep their existing view and live behavior. */
function hasReusedPracticeId(messages: readonly LhMessage[]): boolean {
	if (!messages.some(m => m.role === "assistant" &&
		m.content.some(block => block.type === "toolCall" && block.name === PRACTICE_CONCLUDE_TOOL))) return false;
	const seen = new Map<string, boolean>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const call of message.content) {
			if (call.type !== "toolCall") continue;
			const practice = isNativePracticeTool(call.name);
			const previous = seen.get(call.id);
			if (previous !== undefined && (previous || practice)) return true;
			seen.set(call.id, practice);
		}
	}
	return false;
}

/** Visual readback only. Like saved evidence, bind acknowledgements within
 * their author's batch, then fold in authored order (not result order).
 * Different tools sharing an old ID can be disambiguated by result name;
 * same-name siblings lack that evidence and must not disclose a solution. */
export function legacyPracticeReadback(messages: readonly LhMessage[], live?: Pick<LiveTurnState, "executions" | "streamingIds">) {
	if (!hasReusedPracticeId(messages)) return;
	const cards = new Map<number, Map<number, PracticeCardOccurrence>>();
	const results = new Map<number, PracticeCardOccurrence>();
	const liveIds = new Map<string, number>();
	if (live?.executions.size) for (const message of messages) {
		if (message.role !== "assistant" || !live.streamingIds.has(message.id)) continue;
		for (const call of message.content) if (call.type === "toolCall") {
			liveIds.set(call.id, (liveIds.get(call.id) ?? 0) + 1);
		}
	}
	let active: { call: ToolCall; input: Record<string, unknown> } | undefined;

	for (const [index, message] of messages.entries()) {
		if (message.role === "custom" && message.customType === "problem-dismissed" &&
			active && record(message.details)?.problemCallId === active.call.id) {
			active = undefined;
		}
		if (message.role !== "assistant") continue;
		const calls = new Map<string, Map<string, number | null>>();
		for (const [part, call] of message.content.entries()) {
			if (call.type !== "toolCall") continue;
			let names = calls.get(call.id);
			if (!names) calls.set(call.id, names = new Map());
			names.set(call.name, names.has(call.name) ? null : part);
		}
		if (!calls.size) continue;
		const acknowledgements = new Map<number, { index: number; result: ToolResultMessage }>();
		for (let ri = index + 1; ri < messages.length; ri++) {
			const result = messages[ri]!;
			if (result.role === "assistant") break;
			if (result.role !== "toolResult" || result.lhQuestionOccurrence || readPluginQuestionCancellation(result.details)) continue;
			const part = calls.get(result.toolCallId)?.get(result.toolName);
			if (part != null && !acknowledgements.has(part)) acknowledgements.set(part, { index: ri, result });
		}

		const failed = message.stopReason === "error" || message.stopReason === "aborted" ||
			(message.provider === ANTIGRAVITY_PROVIDER && nativePoseBlocked(message, messages.slice(index + 1)));
		for (const [part, call] of message.content.entries()) {
			if (call.type !== "toolCall" || readPluginQuestionMessageAnnotation(message, part).status !== "absent") continue;
			const ack = acknowledgements.get(part);
			const valid = !failed && !call.argumentsError;
			let card: PracticeCardOccurrence | undefined;
			if (isNativePracticeTool(call.name)) {
				// The live transport is indexed by ID only. Do not use it for
				// historic owners or ambiguous siblings in the current turn.
				card = { useLive: valid && live?.streamingIds.has(message.id) === true && liveIds.get(call.id) === 1 };
				let messageCards = cards.get(index);
				if (!messageCards) cards.set(index, messageCards = new Map());
				messageCards.set(part, card);
				if (ack && (ack.result.isError || valid)) results.set(ack.index, card);
			}

			if (!valid) continue;
			const settled = message.stopReason !== "pending" && ack?.result.isError === false;
			if (call.name === PRACTICE_CONCLUDE_TOOL && card) {
				const acceptedLive = !ack && card.useLive && live?.executions.get(call.id)?.isError === false;
				if (!settled && !acceptedLive) continue;
				if (record(call.arguments)?.outcome === "dismissed") {
					// The host replay follows a marker that already closed the
					// exercise. A replay never belongs to an unrelated next pose.
					if (message.provider !== "synthetic" || message.model !== "synthetic-conclude") active = undefined;
				} else {
					card.canReveal = true;
					card.input = active?.input;
					active = undefined;
				}
			} else if (settled) {
				const input = call.name === PRACTICE_PROBLEM_TOOL ? record(call.arguments)
					: record(readPluginProblemSnapshot(record(ack?.result.details)?.pluginProblem)?.input);
				if (typeof input?.statement === "string" && input.statement.trim()) active = { call, input };
			}
		}
	}
	return { cards, results };
}
