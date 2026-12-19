import assert from "node:assert/strict";
import { test } from "node:test";
import { answeredOptionLetters } from "../src/core/answer-presentation.ts";
import { newAnswerResult } from "../src/core/native-messages.ts";
import {
	buildAnswer, compactAnswerForModel, dismissedAnswer, displayedOptionLetter, normalizeOptions,
	optionBadgeLetter, questionDisplayOptions, resolveCorrect, seededRandom, shuffleOptions, type QuestionData,
} from "../src/core/question-core.ts";

const authored = [
	{ label: "Mercury", value: "m" }, { label: "Venus", value: "v" }, { label: "Earth", value: "e" },
];

function question(kind: "quiz" | "ask", id: string): QuestionData {
	const displayed = questionDisplayOptions(authored, kind, false, id);
	return {
		id, kind, question: "Which planet?", mode: "single-select", ...displayed,
		correctIndices: kind === "quiz" ? resolveCorrect("v", displayed.options).indices : undefined,
		createdAt: "2026-01-01",
	};
}

test("letters map back to authored positions without changing the seeded permutation or grading", () => {
	const q = question("quiz", "q2");
	assert.deepEqual(q.options, shuffleOptions(normalizeOptions(authored), seededRandom(q.id)));
	assert.notDeepEqual(q.options, normalizeOptions(authored), "exercise a nonidentity shuffle");
	for (const [i, option] of q.options.entries()) {
		const letter = String.fromCharCode(65 + i);
		assert.equal(authored[q.optionOrder![letter]! - 1]!.value, option.value);
	}
	const answer = buildAnswer(q, { values: ["v"], thinking: "I ruled out A." }, "quiz");
	const result = newAnswerResult(q.id, "quiz", answer);
	assert.deepEqual(result.details, answer);
	const json = JSON.parse(result.content[0]!.type === "text" ? result.content[0]!.text : "");
	assert.deepEqual(json, {
		kind: "quiz", optionOrder: q.optionOrder, correct: true, thinking: "I ruled out A.",
		answers: [{ index: q.correctIndices![0], label: "Venus", originalIndex: 2, value: "v", letter: String.fromCharCode(64 + q.correctIndices![0]!) }],
	});
	assert.deepEqual(compactAnswerForModel(buildAnswer(q, { dontKnow: true })), { kind: "quiz", dontKnow: true, optionOrder: q.optionOrder });
});

test("ask preserves author order and Other still supplies the map without a selected letter", () => {
	const q = question("ask", "ask1");
	assert.deepEqual(q.options, normalizeOptions(authored));
	assert.deepEqual(q.optionOrder, { A: 1, B: 2, C: 3 });
	assert.deepEqual(compactAnswerForModel(buildAnswer(q, { other: "Mars", thinking: "Not B" })), {
		kind: "ask", optionOrder: { A: 1, B: 2, C: 3 }, other: "Mars", thinking: "Not B",
	});
});

test("pre-lettered source choices keep their references, grade by value and show each letter once", () => {
	const options = [
		{ label: "A：换新 key", value: "fresh" },
		{ label: "**B**：保留 key", value: "retry" },
		{ label: "（Ｃ）立即停止", value: "stop" },
		{ label: "D. 无限重试", value: "loop" },
	];
	for (const raw of [options, JSON.stringify(options)]) {
		const display = questionDisplayOptions(raw, "quiz", false, "q2");
		assert.deepEqual(display.options, normalizeOptions(options));
		assert.deepEqual(display.optionOrder, { A: 1, B: 2, C: 3, D: 4 });
		for (const [i, option] of display.options.entries()) {
			assert.equal(optionBadgeLetter(displayedOptionLetter(display.optionOrder, i + 1), option.label), undefined);
		}
		const answer = buildAnswer({ ...question("quiz", "q2"), ...display,
			correctIndices: resolveCorrect("retry", display.options).indices }, { values: ["retry"] }, "probe");
		assert.deepEqual(compactAnswerForModel(answer).answers, [
			{ index: 2, label: options[1]!.label, originalIndex: 2, value: "retry", letter: "B" },
		]);
		assert.equal(answer.correct, true);
		assert.deepEqual(questionDisplayOptions(raw, "quiz", true, "q2").options, display.options);
	}
});

test("machine keys, code and incomplete prefixes do not disable the normal shuffle", () => {
	for (const labels of [["A.key", "B.key", "C.key"], ["A、foo", "bar", "C、baz"], ["北", "东", "南"]]) {
		const rows = labels.map((label, i) => ({ label, value: "ABC"[i]! }));
		assert.deepEqual(questionDisplayOptions(rows, "quiz", false, "q2").options,
			shuffleOptions(normalizeOptions(rows), seededRandom("q2")));
	}
	assert.equal(optionBadgeLetter("B", "A：历史记录"), "B");
	assert.equal(optionBadgeLetter("C", "C++"), "C");
});

test("older answers infer letters from saved rows, not from author order or a new shuffle", () => {
	const q = question("quiz", "q2");
	const old = buildAnswer({ ...q, optionOrder: undefined }, { values: ["v"] });
	const original = { question: q.question, options: authored, correctAnswer: "v", explanation: "Venus." };
	const snapshot = JSON.stringify(old);
	assert.deepEqual([...answeredOptionLetters(old, original)], [[1, "A"], [2, "B"], [3, "C"]]);
	assert.equal(q.options[1]?.label, "Earth", "the second saved row differs from the second authored row");
	assert.equal(JSON.stringify(old), snapshot, "no stored change");
	assert.deepEqual(compactAnswerForModel(old), { kind: "quiz", answers: [{ index: 3, label: "Venus" }], correct: true });
	assert.equal(answeredOptionLetters(old, undefined).size, 0);
	assert.equal(answeredOptionLetters(old, { ...original, multiSelect: "true" }).size, 0);
	assert.equal(answeredOptionLetters(old, { ...original, options: authored.slice(0, 2) }).size, 0);
	assert.equal(answeredOptionLetters({ ...old, options: old.options!.slice().reverse() }, original).size, 0);
});

test("A–Z only; legacy empty rows don't shift the original index; legacy answers stay unlettered", () => {
	const many = Array.from({ length: 27 }, (_, i) => ({ label: String(i) }));
	assert.equal(questionDisplayOptions(many, "ask", false, "q").optionOrder, undefined);
	const max = questionDisplayOptions(many.slice(0, 26), "ask", false, "q").optionOrder;
	assert.equal(displayedOptionLetter(max, 26), "Z");
	assert.equal(displayedOptionLetter(max, 27), undefined);
	assert.equal(questionDisplayOptions(authored, "quiz", true, "q").optionOrder, undefined);
	assert.equal(questionDisplayOptions(authored, "ask", true, "q").optionOrder, undefined);
	assert.equal(questionDisplayOptions(undefined, "ask", false, "q").optionOrder, undefined);
	assert.deepEqual(questionDisplayOptions([{ label: " " }, ...authored], "ask", false, "q").optionOrder, { A: 2, B: 3, C: 4 });
	const q = question("ask", "legacy");
	const legacy = buildAnswer({ ...q, optionOrder: undefined }, { values: ["m"] });
	assert.deepEqual(compactAnswerForModel(legacy), { kind: "ask", answers: [{ index: 1, label: "Mercury" }] });
	assert.deepEqual(compactAnswerForModel(dismissedAnswer("ask", "Which planet?")), { kind: "ask", dismissed: true });
});
