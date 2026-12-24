/** Admission contract for figure-referencing practice poses (第80题 incident):
 *  a statement that points at a figure the learner must see (图中文字…)
 *  is refused unless the figure actually rides along as an attachment
 *  snapshot or inline. Legacy poses are untouched — the dock degrades them. */
import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { admitPracticeProblem, type PracticeGate } from "../src/agent/tools/practice.ts";
import { practiceProblemInputSchema, problemHasInlineFigure, problemFigureMissing, problemReferencesFigure } from "../src/core/practice-problems.ts";

const SNAP = "a".repeat(64);
const gate = (): PracticeGate => ({ problemActive: false });

test("figure-reference predicate catches deictic figure pointers only", () => {
	for (const s of [
		"图中文字可能带来的安全问题是？",
		"### 第 80 题 · 中等·单选题\n\n如图所示的电路中，电流为多少？",
		"下图中曲线的斜率表示什么？",
		"As shown in Figure 2, what happens?",
	]) assert.equal(problemReferencesFigure(s), true, s);
	for (const s of [
		"解释图片压缩的基本原理。",
		"这道题考察对图形的理解，请举例。",
		"函数图象的平移规律是什么？",
	]) assert.equal(problemReferencesFigure(s), false, s);
	assert.equal(problemHasInlineFigure("看图回答", "![图](images/q.png)"), true);
	assert.equal(problemHasInlineFigure("看图回答", "纯文字材料"), false);
	// The shared verdict: reference + no attachment + no inline figure.
	assert.equal(problemFigureMissing("图中文字是什么？", [undefined], undefined), true);
	assert.equal(problemFigureMissing("图中文字是什么？", [undefined], [{ snapshotId: SNAP }]), false);
	assert.equal(problemFigureMissing("图中文字是什么？", ["![图](q.png)"], undefined), false);
	assert.equal(problemFigureMissing("解释幂等性。", [undefined], undefined), false);
});

test("pose schema carries validated attachment snapshot ids", () => {
	const base = { statement: "图中文字可能带来的安全问题是？\nA. 注入指令\nB. 无风险", mode: "recall", modelSolution: "A" };
	assert.equal(Value.Check(practiceProblemInputSchema, { ...base, attachments: [{ snapshotId: SNAP, caption: "图中文字" }] }), true);
	assert.equal(Value.Check(practiceProblemInputSchema, { ...base, attachments: [{ snapshotId: "not-a-snapshot" }] }), false);
	assert.equal(Value.Check(practiceProblemInputSchema, { ...base, attachments: [] }), false);
});

test("nude figure pose is refused and the gate stays free for a retry", () => {
	const g = gate();
	const refused = admitPracticeProblem(g, { statement: "图中文字可能带来的安全问题是？\nA. x\nB. y" });
	assert.equal(refused?.isError, true);
	assert.match(JSON.stringify(refused?.content), /no figure is attached/);
	assert.equal(g.problemActive, false, "a refused pose must not consume the slot");
});

test("figure pose with an existing snapshot attachment is admitted", () => {
	const g = gate();
	const ok = admitPracticeProblem(g,
		{ statement: "图中文字可能带来的安全问题是？\nA. x\nB. y", attachments: [{ snapshotId: SNAP }] },
		undefined, "problem", (id) => id === SNAP);
	assert.equal(ok, undefined);
	assert.equal(g.problemActive, true);
});

test("figure pose with a snapshot missing from this session is refused", () => {
	const g = gate();
	const refused = admitPracticeProblem(g,
		{ statement: "如图，AB 为直径。", attachments: [{ snapshotId: SNAP }] },
		undefined, "problem", () => false);
	assert.equal(refused?.isError, true);
	assert.equal(g.problemActive, false);
});

test("inline figure in statement or case material satisfies the requirement", () => {
	const g = gate();
	assert.equal(admitPracticeProblem(g, {
		statement: "图中文字说明了什么？\n![截图](q.png)\nA. x\nB. y",
	}), undefined);
	assert.equal(admitPracticeProblem(gate(), {
		statement: "图中文字说明了什么？",
		caseMaterial: "![截图](q.png)",
	}), undefined);
});

test("ordinary text poses are unaffected", () => {
	const g = gate();
	assert.equal(admitPracticeProblem(g, { statement: "解释幂等性，并举例。", attachments: [{ snapshotId: SNAP }] },
		undefined, "problem", () => true), undefined);
	assert.equal(admitPracticeProblem(gate(), { statement: "解释幂等性，并举例。" }), undefined);
});
