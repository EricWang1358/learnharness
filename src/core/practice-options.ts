import { readContentSpans, recoverDocumentLayout } from "./content-reader.ts";
import { optionLetterAt } from "./question-core.ts";

/** Practice supplies a Markdown statement and accepts a text draft. Unlike a
 * quiz, its authored option order and letters must survive unchanged. */
type PracticeOptions = {
	kind: "single" | "multiple" | "bank";
	prompt: string;
	afterOptions?: string;
	options: { answer: string; label: string }[];
	/** True only for judgeOptions' synthesized 正确/错误 pair: the statement
	 *  itself never carried these options, so a bare-letter submission is
	 *  ambiguous to the grading model — selections write the full label
	 *  instead, and pose-time normalization appends them to the statement. */
	synthesized?: boolean;
};

export function isPracticeFillBlank(statement: string): boolean {
	return /填空|选词填|fill[- ]in[- ]the[- ]blank|[_＿]{3,}/i.test(statement);
}

const explicitNonJudgeHeading = /^(?:[ \t]*[#*>-]*[ \t]*[（([【]?(?:简答|论述|计算|编程|填空|单选|多选|单项选择|多项选择|证明|应用|综合)题)/u;
const zhJudge = /(?:^|[\r\n#·•|（([【—\-:：、，,。？?）)\]】][ \t]*|\d+[、.．)）][ \t]*|第[ \t]*\d+[ \t]*题[ \t]*|请)(?:\*\*|__)?(?:判断题|是非题|判断正误|正误(?:判断|题)?)(?:\*\*|__)?(?=$|[\s：:。，,？?（(【[)）\]】—-])/u;
const enJudge = /(?:(?:^|[\r\n#·•|—\-][ \t]*|\d+[、.．)）][ \t]*|[.!?][ \t]+)(?:\*\*|__)?true[ \t]+or[ \t]+false(?:\*\*|__)?(?=$|[\r\n:：?？)）\]】—-]|[ \t]*(?:[:：?？]|$))|[（([【][ \t]*(?:\*\*|__)?true[ \t]+or[ \t]+false(?:\*\*|__)?[ \t]*[）)\]】])/iu;

function isExplicitJudge(statement: string): boolean {
	const visible = statement.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
	return !isPracticeFillBlank(visible) && !explicitNonJudgeHeading.test(visible) && (zhJudge.test(visible) || enJudge.test(visible));
}

function canonicalJudgePair(statement: string) {
	return !/[\u4e00-\u9fff]/u.test(statement) && enJudge.test(statement)
		? [{ answer: "A", label: "A. True", body: "True" }, { answer: "B", label: "B. False", body: "False" }]
		: [{ answer: "A", label: "A、正确", body: "正确" }, { answer: "B", label: "B、错误", body: "错误" }];
}

/** Append the canonical judge options to a bare judge statement so the
 *  persisted statement itself carries A=正确/B=错误 (Q109/Q122). Pure, and
 *  safe on an already-authored statement (returns it unchanged). */
export function withJudgeOptionLines(statement: string): string {
	if (!isExplicitJudge(statement)) return statement;
	if (parsePracticeOptions(statement)?.synthesized !== true) return statement;
	return statement.trimEnd() + "\n" + canonicalJudgePair(statement).map((o) => o.label).join("\n");
}

/** Normalize a bare T/F answer token on the first line (A / B / 对 / 错 /
 *  T / F / √ / × / true / false) into unambiguous wording before submission,
 *  keeping any reasoning lines after it. Only touches judge questions. */
export function normalizeJudgeAnswer(statement: string, draft: string): string {
	if (!isExplicitJudge(statement)) return draft;
	const [line = "", ...rest] = draft.split("\n");
	const trimmed = line.trim().replace(/^[（(\[]/, "");
	const head = trimmed.match(/^(正确|错误|对|错|√|×|true|false|t|f|[ab](?:[、.．][ \t]*(?:正确|错误|true|false))?)(?=$|[\s）)\]、，,。.：:])/i)?.[1];
	if (!head) return draft;
	const pair = canonicalJudgePair(statement);
	const isTrue = /^(正确|对|√|true|t)$/i.test(head) || /^a(?=$|[\s、，,。.：:])/i.test(head) || /^a[、.．][ \t]*(?:正确|true)$/i.test(head);
	const pos = isTrue ? pair[0]! : pair[1]!;
	const restOfLine = trimmed.slice(head.length).replace(/^[）)\]\s、，,。.：:]+/, "").trim();
	const nextLine = `${pos.label}${restOfLine ? " " + restOfLine : ""}`;
	return [nextLine, ...rest].join("\n");
}

/** Plain text for selection lists only. Compare and show the full original
 * question separately, including any code and Markdown. */
export function practicePreview(stem: string): string {
	const short = stem.replace(/^#{1,6}[ \t]+/gmu, "").replace(/\*\*([^*\r\n]+)\*\*/gu, "$1").trim().replace(/\s+/gu, " ");
	return short.length > 120 ? short.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "") + "…" : short;
}

// A new paragraph or a clearly marked instruction ends the choices. Keep
// ambiguous wrapped lines as ordinary Markdown rather than losing content.
const instructionBreak = /\r?\n[ \t]*(?:\r?\n|(?:>\s*)?(?:\*\*|__)?(?:请|作答要求|答题要求|回答要求|要求[：:]|please\b|instructions?:|choose\b|select\b|explain\b))/i;
const leadingBreaks = /^(?:[ \t]*\r?\n)+/;

// A word bank is useful only when the question actually supplies one.
// Don't split code, math, or arbitrary prose into guessed alternatives.
function wordBank(statement: string, visible: string): PracticeOptions | null {
	if (!isPracticeFillBlank(visible)) return null;
	const bank = /(?:备选(?:词语?|项|答案)?|候选(?:词语?|项)?|词库|选项|word bank|options|choices)(?:\*\*|__)?[ \t]*[：:](?:\*\*|__)?\s*([^\r\n]+)/i.exec(visible);
	if (!bank) return null;
	const end = bank.index + bank[0].length;
	if (end < visible.length && visible.slice(end).search(instructionBreak) !== 0) return null;
	const afterOptions = statement.slice(end).replace(leadingBreaks, "");
	const words = bank[1]!.split(/[、，,|]|\s+\/\s+/).map(word => word.trim());
	if (words.length < 2 || words.length > 26 || new Set(words).size !== words.length ||
		words.some(word => !/^[\p{L}\p{N} '’_+-]+$/u.test(word))) return null;
	return {
		kind: "bank",
		prompt: statement.slice(0, end - bank[1]!.length).trimEnd(),
		options: words.map(word => ({ label: word, answer: word })),
		...(afterOptions && { afterOptions }),
	};
}



// Deterministic binary fallback only when a statement explicitly marks itself
// as a true/false question and has no parseable authored A/B options.
function judgeOptions(statement: string, visible: string): PracticeOptions | null {
	if (isPracticeFillBlank(visible) || explicitNonJudgeHeading.test(visible)) return null;
	const zh = zhJudge.test(visible);
	if (!zh && !enJudge.test(visible)) return null;
	const english = !zh && !/[\u4e00-\u9fff]/u.test(visible);
	return {
		kind: "single",
		prompt: statement,
		synthesized: true,
		options: english
			? [{ answer: "A", label: "A. True" }, { answer: "B", label: "B. False" }]
			: [{ answer: "A", label: "A、正确" }, { answer: "B", label: "B、错误" }],
	};
}

export function parsePracticeOptions(source: string): PracticeOptions | null {
	// Use the same display-only recovery as ToolContentResponse for providers
	// that escape newlines twice. Keep the persisted tool input untouched.
	const statement = (source.includes("\\n") ? recoverDocumentLayout(source) : source).trimEnd();
	// Keep offsets into the original string. An A. inside a program or
	// formula cannot start an option, but both can be part of option text.
	const blocks = new Map<number, number>();
	let offset = 0;
	const visible = readContentSpans(statement).map(span => {
		const start = offset;
		offset += span.raw.length;
		if (span.kind === "prose") return span.raw;
		// A label on its own line may be followed by a complete code fence
		// or a display equation. An unfinished fence is opaque, never a choice.
		const body = span.raw.trim();
		const fence = span.kind === "code" && /^(`{3,}|~{3,})/.exec(body)?.[1];
		const lastLine = body.slice(body.lastIndexOf("\n") + 1).trim();
		if ((span.kind === "math" && span.display) ||
			(fence && body.includes("\n") && lastLine.startsWith(fence) && /^(?:`+|~+)$/.test(lastLine))) {
			const at = start + span.raw.length - span.raw.trimStart().length;
			blocks.set(at, at + body.length);
		}
		return "\uFFFC".repeat(span.raw.length);
	}).join("");
	// Lists, full-width punctuation, bold labels and the compact form found
	// in imported Word exams (e.g. 3分A、5B、6C、4D、3).
	const marker = /(?:^|(?<=[\s：:？?])|(?=[A-ZＡ-Ｚ][、．]))([-+*][ \t]+)?(?:\*\*|__)?(?:[（(]([A-ZＡ-Ｚ])[）)]|([A-ZＡ-Ｚ])(?:\*\*|__)?[、.．:：)）])/gu;
	const candidates = Array.from(visible.matchAll(marker), match => ({
		index: match.index, answer: (match[2] ?? match[3])!.normalize("NFKC"),
		bulletLength: match[1]?.length ?? 0, markerLength: match[0].length,
	}));
	// Ignore incidental markers in the stem (e.g. “关于 C、C++ ...”).
	const start = candidates.findIndex(match => match.answer === "A");
	if (start < 0) return wordBank(statement, visible) ?? judgeOptions(statement, visible);
	const labels = candidates.slice(start);
	const first = labels[0];
	if (!first || labels.length < 2) return judgeOptions(statement, visible);
	const before = visible.slice(0, first.index).trimEnd();
	if (!before || (!/[\r\n]/.test(visible.slice(before.length, first.index)) &&
		!/[?？]|[（(]\s*[）)]|单选|多选|选择|选项|填空|\d分|choose|which|select|[：:]$/i.test(before))) return null;
	const options: PracticeOptions["options"] = [];
	let afterOptions: string | undefined;
	for (const [i, match] of labels.entries()) {
		const { answer, index, markerLength, bulletLength } = match;
		if (answer !== optionLetterAt(i + 1)) return null;
		let end = labels[i + 1]?.index;
		const bodyStart = index + markerLength;
		const line = visible.slice(bodyStart, end);
		const prefix = /^[^\r\n]*\r?\n[ \t]*/.exec(line)?.[0];
		// A new paragraph after a non-empty option starts the instructions.
		const blockStart = prefix && bodyStart + (prefix.trim() ? prefix.length : line.length - line.trimStart().length);
		const blockEnd = blockStart ? blocks.get(blockStart) : undefined;
		if (i > 0 && (end === undefined || labels[i + 1]?.answer !== optionLetterAt(i + 2))) {
			// Instructions can themselves mention letters ("请从 A、B、C 中选").
			const from = blockEnd ?? index;
			const block = visible.slice(from, end);
			const boundary = block.search(instructionBreak);
			if (boundary >= 0 && block.slice(boundary).trim()) {
				end = from + boundary;
				afterOptions = statement.slice(end).replace(leadingBreaks, "");
			}
		}
		const raw = statement.slice(index, end).trimEnd();
		const body = raw.slice(markerLength).trim();
		// Don't put interactive links inside buttons, swallow a trailing
		// paragraph, or split ambiguous multiline Markdown.
		if (!body || (/[\r\n]/.test(raw) && blockEnd !== index + raw.length) ||
			/\]\(|https?:\/\//i.test(visible.slice(index, end))) return null;
		options.push({ answer, label: raw.slice(bulletLength) });
		if (afterOptions) break;
	}
	const multiple = /多选|多项选择|不定项|select all|multiple[- ](?:select|answers)/i.test(before);
	return {
		kind: multiple ? "multiple" : "single", prompt: statement.slice(0, before.length), options,
		...(afterOptions && { afterOptions }),
	};
}

/** No separate answer state. Restored drafts, typing, dictation and clicks
 * all refer to the same text. Only replace a recognized answer line. */
export function practiceSelection(problem: PracticeOptions, draft: string) {
	const [line = ""] = draft.split("\n", 1);
	const answers = problem.options.map(option => option.answer);
	const multiple = problem.kind === "multiple";
	const text = line.trim();
	const letters = text.normalize("NFKC").toUpperCase();
	const byLabel = new Map(problem.options.map((o) => [o.label.normalize("NFKC").toUpperCase(), o.answer]));
	const token = letters.split(/[、,.\s]+/u)[0] ?? "";
	const values = problem.kind === "bank" ? [text] :
		multiple ? letters.split(/[、, \t]+/) : [byLabel.get(letters) ?? token];
	const selected = new Set(values.every(value => answers.includes(value)) ? values : []);
	return {
		selected,
		choose(answer: string) {
			const [a, b] = problem.options;
			const canonicalJudge = problem.kind === "single" && problem.options.length === 2 &&
				!!a && !!b && (a.label === "A、正确" || a.label === "A. True") && (b.label === "B、错误" || b.label === "B. False");
			const chosen = multiple
				? answers.filter(value => selected.has(value) !== (answer === value)).join("、")
				: problem.synthesized || canonicalJudge ? problem.options.find((o) => o.answer === answer)?.label ?? answer : answer;
			const rest = selected.size ? draft.slice(line.length) : draft && "\n" + draft;
			return chosen ? chosen + rest : rest.slice(1);
		},
	};
}
