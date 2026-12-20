import { messageAnchorId, optionBadgeLetter, optionLetterAt, parsePracticeOptions, type RetestDetail, type RetestQuestion } from "@/src/core";

export type RetestProblem = {
	prompt: string;
	after?: string;
	choices: string[];
	multiple: boolean;
	bank?: boolean;
	thinkFirst: boolean;
	key?: number[];
};

/** Only hide standalone choices. A word bank, a missing passage or references
 * to the choices make blind recall a different (sometimes impossible) task. */
function dependsOnOptions(stem: string) {
	return /下列|如下|以下|下[面述]|上[面述]|各项|选出|选项|(?:哪|何)(?:个|一|几|些|种|项|组|条|句|对|段|类|款|位)|[是为]哪|说法|[对错]误?的是|不?(?:正确|合理|恰当|符合|成立|合适)的(?:是|有)|多选|不定项|判断题|正误|是非题|\b(?:which|following|below|above|choices?|options?|select|choose|true or false)\b/i.test(stem);
}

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
	const thinkFirst = choices.length > 1 && !multiple && parsed?.kind !== "bank" && !!prompt.trim() &&
		!dependsOnOptions([detail.context, prompt, parsed?.afterOptions].join("\n"));
	return { prompt, after: parsed?.afterOptions, choices, multiple, thinkFirst, key: reliable ? key : undefined,
		...(parsed?.kind === "bank" ? { bank: true } : {}) };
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

export function retestResponse(problem: RetestProblem, selected: number[], text: string) {
	return [...problem.choices.filter((_, i) => selected.includes(i)), text.trim()].filter(Boolean).join("\n");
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
