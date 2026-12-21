import { normalizeOptions, resolveCorrect, type QuizToolInput } from "./question-core.ts";
import { parseQuizInput } from "./tool-parts.ts";

type Quiz = Pick<QuizToolInput, "question" | "options" | "correctAnswer">;

// Inspect the text a learner sees, never the machine keys or shuffled letters.
// Approximate display width in half-width characters, ignoring whitespace.
function width(text: string) {
	let size = 0;
	for (const c of text) {
		if (!/\s/u.test(c)) size += /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60]/u.test(c) ? 2 : 1;
	}
	return size;
}

const emphasis = /\*\*\S.*?\*\*|(?:^|\s)__\S.*?__(?:\s|$)|<strong\b|[✅✓✔]/iu;
const reason = /\b(?:because|therefore|which means|as a result|so that|in order to)\b|因为|所以|因此|这是由于|这意味着|从而|进而|因為|這意味著|從而|進而/iu;
const absolute = /\b(?:never|always|impossible|guaranteed|unconditionally)\b|永远|永遠|必然|绝不|絕不|一定会|一定會|无条件|無條件|总是|總是/iu;
const qualified = /\b(?:unless|provided|depends|sometimes|may|only if)\b|取决于|取決於|可能|未必|除非|有时|有時/iu;
const notation = /[`$]|\\[a-z]+\{|https?:\/\/|=>|[{}]|[=<>][=<>]/iu;
const prose = (s: string) => /\p{Script=Han}{6}/u.test(s) || (s.match(/\p{L}+/gu)?.length ?? 0) >= 5;
const keyText = (s: string) => s.normalize("NFC").toLowerCase().replace(/[\s\p{P}]+/gu, "");

/** High-confidence surface cues only. This is deliberately separate from
 * quizInputProblems: a questionable item must still display, replay and grade. */
export function quizCue(input: Quiz): string | undefined {
	const options = normalizeOptions(input.options);
	const { indices, error } = resolveCorrect(input.correctAnswer, options);
	if (error || !indices.length || indices.length === options.length) return;
	// Distinct machine values can still give a correct and an incorrect
	// answer identical visible text. Preserve case, punctuation and code.
	const correct = new Set(indices);
	const visible = options.map(o => o.label.trim().normalize("NFC"));
	const keys = new Set(visible.filter((_, i) => correct.has(i + 1)));
	if (visible.some((label, i) => !correct.has(i + 1) && keys.has(label))) {
		return "A keyed choice and a distractor have identical text. Make the decisive difference visible.";
	}
	// Ignore the contents of inline notation without exempting an entire
	// prose item just because one choice mentions `grep` or a variable.
	const labels = options.map(o => o.label.replace(/`[^`\n]+`|\$[^$\n]+\$/gu, " • "));
	const isolatesKey = (test: (label: string) => boolean) =>
		labels.every((label, i) => test(label) === correct.has(i + 1));

	if (isolatesKey(s => emphasis.test(s))) return "Only the keyed choices have distinctive emphasis.";
	if (isolatesKey(s => reason.test(s) && width(s) >= 12)) return "Only the keyed choices give a reason.";
	if (labels.length >= 3 && labels.every((s, i) => correct.has(i + 1) ? qualified.test(s) && !absolute.test(s) : absolute.test(s))) {
		return "Only the keyed choices are qualified, while all alternatives use absolutes.";
	}
	// Equations, source fragments, technical identifiers and short names
	// routinely vary in length. Do not infer a cue from those differences.
	if (labels.some(s => notation.test(s))) return;
	const stem = keyText(input.question);
	if (isolatesKey(s => width(s) >= 24 && prose(s) && stem.includes(keyText(s)))) {
		return "The stem repeats the keyed claim verbatim.";
	}
	if (labels.length < 3 || indices.length !== 1) return;
	const index = indices[0]! - 1;
	const label = labels[index]!;
	const size = width(label);
	const others = labels.filter((_, i) => i !== index);
	const lengths = others.map(width);
	// Compare against the nearest alternative, not the average. Require both
	// an appreciable gap and a ratio, so one unusually short foil cannot trip it.
	if (prose(label) && lengths.every(n => size >= n * 1.55 && size - n >= 20)) {
		return "The keyed claim is conspicuously longer than every alternative.";
	}
	if (others.every(prose) && lengths.every(n => n >= size * 2 && n - size >= 24)) {
		return "The keyed claim is conspicuously shorter than every alternative.";
	}
}

/** Use the actual issued call, including historic encoded options. Never rely
 * on a client-provided verdict about item quality or rewrite past answers. */
export function weakQuizEvidence(tool: string, input: unknown, answer: { correct?: boolean; dismissed?: boolean; dontKnow?: boolean }) {
	if ((tool !== "probe" && tool !== "quiz") || answer.dismissed || answer.dontKnow || typeof answer.correct !== "boolean") return false;
	const quiz = parseQuizInput(input);
	return !!quiz && !!quizCue(quiz);
}
