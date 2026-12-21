import assert from "node:assert/strict";
import { test } from "node:test";
import { quizCue, weakQuizEvidence } from "../src/core/quiz-quality.ts";
import { parseQuizInput } from "../src/core/tool-parts.ts";
import { inputAppends } from "../src/core/input-events.ts";
import { questionDisplayOptions, resolveCorrect, type QuestionAnswerData } from "../src/core/question-core.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const labels = [
	"两者失败机制相同：甲的 Thought 就是隐式计划，乙只是把同一份计划显式写了出来",
	"甲缺少对整体目标的显式表示，每步只对当前 observation 做贪心反应；乙的计划在信息不足时就固化了，与 observation 冲突时需要显式重规划才能纠正",
	"甲的上下文窗口不够，丢掉了已读过的内容；乙不能调用工具，所以没法验证 fixture 是否存在",
	"甲的模型推理能力弱于乙；乙的失败只是计划步骤列得不够细",
];
const item = (choices: string[], key = 1, question = "哪种判断有证据支持？") => ({
	question, explanation: "Post-answer explanation.",
	options: choices.map((label, i) => ({ label, value: "key-" + i })), correctAnswer: "key-" + key,
});

test("duplicate displayed answers with different keys are weak evidence, even for short code and math", () => {
	const same = item(["x++", "++x", " ++x "]);
	assert.match(quizCue(same)!, /identical text/);
	assert.equal(weakQuizEvidence("probe", same, { correct: false }), true);
	assert.equal(quizCue(item(["x++", "++x", "++X"])), undefined);
	assert.equal(quizCue(item(["A + B", "A - B", "A / B"])), undefined);
	assert.match(quizCue(item(["café", "cafe\u0301", "tea"]))!, /identical text/);
});

test("a long bilingual answer remains detectable in every position, including saved encoded options", () => {
	const draft = item(labels);
	const original = structuredClone(draft);
	const positions = new Set<number>();
	for (let i = 0; i < 32; i++) {
		const { options } = questionDisplayOptions(draft.options, "quiz", false, "trial-" + i);
		const { indices } = resolveCorrect(draft.correctAnswer, options);
		positions.add(indices[0]!);
		assert.match(quizCue({ ...draft, options })!, /longer/);
	}
	assert.equal(positions.size, 4);
	assert.match(quizCue(item(labels.map(s => s.replace("fixture", "`fixture`"))))!, /longer/);
	const saved = { ...draft, options: JSON.stringify(draft.options) };
	assert.ok(parseQuizInput(saved), "low-quality history must remain readable and answerable");
	assert.equal(weakQuizEvidence("quiz", saved, { correct: true }), true);
	assert.equal(weakQuizEvidence("probe", saved, { correct: false }), true);
	assert.deepEqual(draft, original);
});

test("key resolution uses values and detects distinctive reasons, emphasis, copied text and inverse length cues", () => {
	assert.match(quizCue(item(["先修改业务函数", "先补夹具，因为缺了输入", "先重跑失败用例"]))!, /reason/);
	assert.match(quizCue(item(["A", "**B**", "C"]))!, /emphasis/);
	assert.match(quizCue(item(["Never replan", "It depends on the new observation", "Always replan"]))!, /absolutes/);
	assert.match(quizCue(item(["保留", "保留，因為前提未變", "放弃"]))!, /reason/);
	assert.match(quizCue(item(["A", "保留计划并检查当前前提是否成立", "C"], 1, "应保留计划并检查当前前提是否成立。怎么做？"))!, /verbatim/);
	assert.match(quizCue(item(["When the old next step fails, retry the same operation.", "Replan.", "When the input changes, clear every piece of context."]))!, /shorter/);
	const multi = { ...item(["**A**", "B", "**C**"]), multiSelect: true, correctAnswer: ["key-2", "key-0"] };
	assert.match(quizCue(multi)!, /emphasis/);
	assert.equal(quizCue({ ...multi, correctAnswer: ["key-2", "key-1"] }), undefined);
	assert.equal(quizCue({ ...multi, correctAnswer: "missing" }), undefined);
});

test("parallel transfers, names, math, code, ordinary binary decisions and near ties do not trigger a rewrite", () => {
	const parallel = ["补回完整诊断是纠偏的主要条件", "撤去原有计划是纠偏的主要条件", "两项改动合用才有明显纠偏效果", "两项改动单用都有明显纠偏效果"];
	for (let key = 0; key < parallel.length; key++) assert.equal(quizCue(item(parallel, key)), undefined);
	for (const choices of [
		["巴黎", "乌鲁木齐", "旧金山"],
		["x", "$\\frac{a+b}{c+d} + x^2 + y^2 + z^2$", "y"],
		["a", "`if (result) return await load(context, extra)`", "b"],
		["`if`", "`because this is code`", "`else`"],
		["A", "Keep the original plan if the new observation is consistent."],
		["A", "Inspect the original failing step and collect fresh evidence.", "Inspect the original test and confirm the fixture is missing."],
		["遗漏了操作，所以失败", "遗漏了证据，所以失败", "遗漏了约束，所以失败"],
	]) assert.equal(quizCue(item(choices)), undefined);
});

test("the issued question controls the evidence flag, preserving the grade, thinking and confidence", () => {
	const submit = (draft: ReturnType<typeof item>, fields: Partial<QuestionAnswerData> = {}) => {
		const messages = [{ role: "assistant", id: "m", content: [{ type: "toolCall", name: "probe", id: "q", arguments: draft }] }] as unknown as LhMessage[];
		const answer: QuestionAnswerData = {
			kind: "quiz", questionText: draft.question, answers: [], correct: true, dontKnow: false, confidence: 90,
			thinking: "I guessed", answeredAt: "2026-12-17T10:00:00Z", ...fields,
		};
		const [result] = inputAppends({ messages }, { type: "answer", toolCallId: "q", answer });
		assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text");
		const model = JSON.parse(result.content[0].text);
		assert.equal(model.weakEvidence, (result.details as unknown as QuestionAnswerData).weakEvidence);
		return model;
	};
	assert.deepEqual(submit(item(labels)), { kind: "quiz", correct: true, confidence: 90, thinking: "I guessed", weakEvidence: true });
	assert.equal(submit(item(["2", "4", "6"]), { weakEvidence: true }).weakEvidence, undefined);
	assert.equal(submit(item(labels), { dontKnow: true }).weakEvidence, undefined);
	assert.equal(submit(item(labels), { dismissed: true }).weakEvidence, undefined);
	for (const tool of ["ask_user_question", "explain", "recall", "problem"]) {
		assert.equal(weakQuizEvidence(tool, item(labels), { correct: true }), false);
	}
	assert.equal(weakQuizEvidence("probe", { question: "old partial record" }, { correct: true }), false);
});
