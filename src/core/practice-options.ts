import { readContentSpans, recoverDocumentLayout } from "./content-reader.ts";
import { optionLetterAt } from "./question-core.ts";

/** Practice supplies a Markdown statement and accepts a text draft. Unlike a
 * quiz, its authored option order and letters must survive unchanged. */
type PracticeOptions = {
	kind: "single" | "multiple" | "bank";
	prompt: string;
	options: { answer: string; label: string }[];
};

export function isPracticeFillBlank(statement: string): boolean {
	return /填空|选词填|fill[- ]in[- ]the[- ]blank|[_＿]{3,}/i.test(statement);
}

// A word bank is useful only when the question actually supplies one.
// Don't split code, math, or arbitrary prose into guessed alternatives.
function wordBank(statement: string, visible: string): PracticeOptions | null {
	if (!isPracticeFillBlank(visible)) return null;
	const bank = /(?:备选(?:词语?|项|答案)?|候选(?:词语?|项)?|词库|选项|word bank|options|choices)[ \t]*[：:]\s*([^\r\n]+)$/i.exec(visible);
	if (!bank) return null;
	const words = bank[1]!.split(/[、，,|]|\s+\/\s+/).map(word => word.trim());
	if (words.length < 2 || words.length > 26 || new Set(words).size !== words.length ||
		words.some(word => !/^[\p{L}\p{N} '’_+-]+$/u.test(word))) return null;
	return {
		kind: "bank",
		prompt: statement.slice(0, -bank[1]!.length).trimEnd(),
		options: words.map(word => ({ label: word, answer: word })),
	};
}

export function parsePracticeOptions(source: string): PracticeOptions | null {
	// Use the same display-only recovery as ToolContentResponse for providers
	// that escape newlines twice. Keep the persisted tool input untouched.
	const statement = (source.includes("\\n") ? recoverDocumentLayout(source) : source).trimEnd();
	// Keep offsets into the original string. An A. inside a program or
	// formula cannot start an option, but both can be part of option text.
	const visible = readContentSpans(statement).map(span =>
		span.kind === "prose" ? span.raw : "\uFFFC".repeat(span.raw.length)).join("");
	// Lists, full-width punctuation, bold labels and the compact form found
	// in imported Word exams (e.g. 3分A、5B、6C、4D、3).
	const marker = /(?:^|(?<=[\s：:？?])|(?=[A-ZＡ-Ｚ][、．]))([-+*][ \t]+)?(?:\*\*|__)?(?:[（(]([A-ZＡ-Ｚ])[）)]|([A-ZＡ-Ｚ])(?:\*\*|__)?[、.．:：)）])/gu;
	const candidates = Array.from(visible.matchAll(marker), match => ({
		index: match.index, answer: (match[2] ?? match[3])!.normalize("NFKC"),
		bulletLength: match[1]?.length ?? 0, markerLength: match[0].length,
	}));
	// Ignore incidental markers in the stem (e.g. “关于 C、C++ ...”).
	const start = candidates.findIndex(match => match.answer === "A");
	if (start < 0) return wordBank(statement, visible);
	const labels = candidates.slice(start);
	const first = labels[0];
	if (!first || labels.length < 2 || !optionLetterAt(labels.length)) return null;
	const before = visible.slice(0, first.index).trimEnd();
	if (!before || (!/[\r\n]/.test(visible.slice(before.length, first.index)) &&
		!/[?？]|[（(]\s*[）)]|单选|多选|选择|选项|填空|\d分|choose|which|select|[：:]$/i.test(before))) return null;
	const options: PracticeOptions["options"] = [];
	for (const [i, match] of labels.entries()) {
		const { answer, index, markerLength, bulletLength } = match;
		if (answer !== optionLetterAt(i + 1)) return null;
		const raw = statement.slice(index, labels[i + 1]?.index).trimEnd();
		const body = raw.slice(markerLength).trim();
		// Don't put interactive links inside buttons, swallow a trailing
		// paragraph, or split ambiguous multiline Markdown.
		if (!body || /[\r\n]|\]\(|https?:\/\//i.test(raw)) return null;
		options.push({ answer, label: raw.slice(bulletLength) });
	}
	const multiple = /多选|多项选择|不定项|select all|multiple[- ](?:select|answers)/i.test(before);
	return { kind: multiple ? "multiple" : "single", prompt: statement.slice(0, before.length), options };
}

/** No separate answer state. Restored drafts, typing, dictation and clicks
 * all refer to the same text. Only replace a recognized answer line. */
export function practiceSelection(problem: PracticeOptions, draft: string) {
	const [line = ""] = draft.split("\n", 1);
	const answers = problem.options.map(option => option.answer);
	const multiple = problem.kind === "multiple";
	const text = line.trim();
	const letters = text.normalize("NFKC").toUpperCase();
	const values = problem.kind === "bank" ? [text] :
		multiple ? letters.split(/[、, \t]+/) : [letters];
	const selected = new Set(values.every(value => answers.includes(value)) ? values : []);
	return {
		selected,
		choose(answer: string) {
			const chosen = multiple
				? answers.filter(value => selected.has(value) !== (answer === value)).join("、")
				: answer;
			const rest = selected.size ? draft.slice(line.length) : draft && "\n" + draft;
			return chosen ? chosen + rest : rest.slice(1);
		},
	};
}
