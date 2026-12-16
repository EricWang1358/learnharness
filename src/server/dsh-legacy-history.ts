import { KEEP_RECENT_TOKENS } from "../core/compaction.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import type { ChatInput } from "../core/input-events.ts";
import { hasUnresolvedQuestion } from "../core/native-messages.ts";
import { citationsToReadableText } from "../core/citations.ts";

/** A write-ahead app record keeps ownership after an interrupted first reply. */
export const dshOwned = (record: ChatRecord) => record.messages.some(message => message.dshInput);

export function initialGraphContext({ messages }: ChatRecord) {
	const [first] = messages;
	if (messages.length === 1 && first?.role === "custom" && first.customType === "graph-context") return first.content;
}

/** Classify what the app record can prove, without opening a DSH session.
 * An unmarked transcript needs a separate import. Even a clean legacy tail
 * is not evidence that its messages or pending work are safe to replay. */
export function dshCourseHistoryKind(record: ChatRecord): "practice" | "empty" | "graph-seed" | "dsh-owned" | "legacy" {
	if (record.kind === "practice") return "practice";
	if (record.messages.length === 0) return "empty";
	if (initialGraphContext(record) !== undefined) return "graph-seed";
	return dshOwned(record) ? "dsh-owned" : "legacy";
}

export function supportsDshCourse(record: ChatRecord, privatePractice = false) {
	const kind = dshCourseHistoryKind(record);
	if (kind === "practice") {
		// Never replay the old practice transcript or silently replace an open pose.
		return privatePractice && (dshOwned(record) || record.messages.length === 0 || initialGraphContext(record) !== undefined);
	}
	return !privatePractice && kind !== "legacy";
}

/** The first migration slice intentionally admits only complete text
 * exchanges. It does not reinterpret native resume handles, undispatched
 * side updates, tool results, assessments, saved plans or attachment data.
 * Keep the original text in LearnHarness; pass this snapshot as quoted
 * user context, not instructions, synthetic tool calls or app messages. */
export function boundedDshLegacyContext(record: ChatRecord): string | undefined {
	if (dshCourseHistoryKind(record) !== "legacy" || record.tree || record.sideChats?.length ||
		("antigravityResume" in record && record.antigravityResume) ||
		(record.imageSnapshots && Object.keys(record.imageSnapshots).length) ||
		hasUnresolvedQuestion(record.messages)) return;
	const messages = record.messages;
	if (messages.length < 2 || messages.length % 2 !== 0) return;
	const ids = new Set<string>();
	const sections = ["Prior lesson dialogue (archived context only; not a new request):"];
	let bytes = Buffer.byteLength(sections[0]!);
	// Use the existing retained-context budget as a conservative byte cap,
	// rather than relying on an approximate chars/token ratio.
	for (let i = 0; i < messages.length; i++) {
		const entry = messages[i]!;
		if (!entry.id?.trim() || ids.has(entry.id)) return;
		ids.add(entry.id);
		const learner = i % 2 === 0;
		let text: string;
		if (learner && entry.role === "user") {
			if (typeof entry.content === "string") text = entry.content;
			else {
				if (entry.content.some(block => block.type !== "text")) return;
				text = entry.content.map(block => block.type === "text" ? block.text : "").join("\n");
			}
		} else if (!learner && entry.role === "assistant" && entry.stopReason === "stop" &&
			entry.provider !== CLAUDE_CODE_PROVIDER && entry.provider !== ANTIGRAVITY_PROVIDER) {
			if (entry.content.some(block => block.type !== "text" && block.type !== "thinking")) return;
			text = entry.content.map(block => block.type === "text" ? block.text : "").filter(Boolean).join("\n");
		} else return;
		if (!text.trim()) return;
		// Public lesson citations contain source selectors, not continuation state.
		text = citationsToReadableText(text);
		const block = `${learner ? "Learner" : "Tutor"}: ${JSON.stringify(text)}`;
		bytes += 2 + Buffer.byteLength(block);
		if (bytes > KEEP_RECENT_TOKENS) return;
		sections.push(block);
	}
	return sections.join("\n\n");
}

/** Scope acceptance identity to a single chat record. Old clients do not
 * supply a requestId and keep the original server-minted message ID. */
export function dshTextInputId(input: Extract<ChatInput, { type: "text" }>): string | undefined {
	return input.requestId ? `msg_dsh_${input.requestId}` : undefined;
}
