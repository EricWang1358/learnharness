import type { LhMessage, LhViewPart } from "../src/core";

/** Only a current-turn teaching passage warrants a separate reading stage.
 * Stop at the previous answer, even if both calls share a transcript group. */
export function missingCheckPassage(messages: readonly LhMessage[], owner: string) {
	const index = messages.findLastIndex(m => m.id === owner);
	const message = messages[index];
	if (message?.role !== "assistant" || message.api !== "dsh") return false;
	for (let i = index; i >= 0; --i) {
		const m = messages[i]!;
		if (m.role === "user" || (m.role === "toolResult" && ["quiz", "probe", "recall", "explain", "probe_done"].includes(m.toolName))) break;
		if (m.role === "assistant" && m.content.some(b => b.type === "text" && b.text.trim())) return false;
	}
	return true;
}

/** A failed tool can leave just a reasoning block behind. Join only
 * adjacent traces, without changing the message indexes or the transcript. */
export function reasoningGroups(parts: readonly LhViewPart[], active?: string) {
	const groups = new Map<number, { text: string; streaming: boolean } | null>();
	let head: number | undefined;
	for (const [index, part] of parts.entries()) {
		if (part.type === "step-start") continue;
		if (part.type !== "reasoning") { head = undefined; continue; }
		const streaming = !!part.id && part.id === active;
		if (head === undefined) {
			head = index;
			groups.set(index, { text: part.text ?? "", streaming });
		} else {
			const group = groups.get(head)!;
			group.text += "\n\n" + (part.text ?? "");
			group.streaming ||= streaming;
			groups.set(index, null);
		}
	}
	return groups;
}
