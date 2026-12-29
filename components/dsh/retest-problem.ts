import { messageAnchorId, optionBadgeLetter, optionLetterAt, parsePracticeOptions, type RetestDetail, type RetestQuestion } from "@/src/core";
import { makeRetestProblem, type RetestProblem } from "./retest-core";
export { retestResponse, type RetestProblem } from "./retest-core";

export function retestProblem(detail: RetestQuestion): RetestProblem {
	const parsed = detail.kind === "practice" && !detail.options?.length ? parsePracticeOptions(detail.question) : null;
	const choices = detail.options?.map((label, index) => {
		const letter = optionBadgeLetter(optionLetterAt(index + 1), label);
		return letter ? letter + ". " + label : label;
	}) ?? parsed?.options.map(o => o.label) ?? [];
	const prompt = parsed?.prompt ?? detail.question;
	const multiple = detail.multiple ?? parsed?.kind === "multiple";
	const key = detail.correct;
	const reliable = !!detail.options?.length && key?.length && (multiple || key.length === 1) &&
		new Set(key).size === key.length && key.every(i => Number.isInteger(i) && i >= 0 && i < choices.length);
	return makeRetestProblem({ prompt, after: parsed?.afterOptions, choices, multiple, key: reliable ? key : undefined,
		...(parsed?.kind === "bank" ? { bank: true } : {}) }, detail.context);
}

/** An explicit selection has a known index. Free recall is never marked
 * wrong by string matching. A unique verbatim option may be confirmed,
 * but near matches, code, formulas and explanations need human review. */
export function checkRetest(problem: RetestProblem, picks: number[], text: string): "correct" | "retry" | "compare" {
	const { key, choices } = problem;
	if (!key) return "compare";
	if (picks.length) {
		return picks.length === key.length && key.every(i => picks.includes(i)) ? "correct" : "retry";
	}
	const typed = text.trim();
	if (typed && key.length === 1) {
		const matches = choices.map(label => label.replace(/^[A-Z][.、．:：)）]\s*/u, "").trim() === typed);
		if (matches[key[0]!] && matches.filter(Boolean).length === 1) return "correct";
	}
	return "compare";
}

export function retestSource({ course, messageId }: Pick<RetestDetail, "course" | "messageId">) {
	return "/chat/" + encodeURIComponent(course) + (messageId ? "#" + encodeURIComponent(messageAnchorId(messageId)) : "");
}

/** Only disclose what the learner can inspect in the editable draft. */
export function variantDraft(detail: RetestDetail, instruction: string, focus?: string, blind = false) {
	const problem = retestProblem(detail);
	const hide = blind && problem.thinkFirst;
	return [instruction, focus, detail.context, hide ? problem.prompt : detail.question,
		!hide && detail.options?.length && problem.choices.join("\n")].filter(Boolean).join("\n\n");
}
