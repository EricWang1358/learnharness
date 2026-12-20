import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { RetestDetail } from "../src/core/dsh-workspace.ts";
import { checkRetest, retestProblem, retestResponse, retestSource, variantDraft } from "../components/dsh/retest-problem.ts";
import { matchPhoneReview, mobilePack, packFilename, phoneReview } from "../components/dsh/mobile-pack.ts";
import { unpackMobileTool } from "../components/dsh/mobile-tools.ts";
import { readPack } from "../integrations/dsh-go-learnh/lib/pack.js";

test("phone downloads keep exact bytes and reject stale, corrupted or misnamed assets", async () => {
	const bytes = Buffer.from([31, 139, 8, 0, 0, 127, 128, 255]);
	const asset = { data: bytes.toString("base64"), name: "dsh-go-learnh-0.1.0.tgz",
		sha256: createHash("sha256").update(bytes).digest("hex") };
	assert.deepEqual((await unpackMobileTool("plugin", asset)).bytes, new Uint8Array(bytes));
	await assert.rejects(unpackMobileTool("editor", asset));
	for (const change of [
		null, { data: "MTIz" }, { sha256: "." }, { data: "!" }, { data: "A".repeat(2_000_001) },
		{ name: "../" + asset.name }, { name: asset.name + ".exe" }, { name: "dsh-go-learnh-latest.tgz" },
	]) await assert.rejects(unpackMobileTool("plugin", change && { ...asset, ...change }));
});

test("reading-only packs work with a completely empty review history", () => {
	const materials = [{ title: "幂等", text: "同一请求的多次提交应产生与单次相同的效果。" }];
	const pack = mobilePack("复习资料", [], materials, false, false);
	const phone = readPack(Buffer.from(JSON.stringify(pack)), "资料.json");
	assert.deepEqual(phone.materials, materials);
	assert.deepEqual(phone.questions, []);
});

const sample: RetestDetail = {
	id: "source", course: "class-4", messageId: "msg #42", title: "C语言", kind: "quiz",
	time: null, status: "pending", reason: "incorrect", preview: "原题",
	question: "若 n=10，整数除法 n/3 的值是多少？",
	options: ["A、5", "B、6", "C、3", "D、4"], correct: [2],
};

test("a review marker only identifies questions in its original order and pack", async () => {
	const pack = mobilePack("单测", Array.from("123456", n => ({ ...sample, question: n })), [], true, true);
	const hash = createHash("sha256").update(JSON.stringify(pack)).digest("hex");
	const marker = "LearnH-1 " + hash + " PHURSN";
	assert.deepEqual(await phoneReview(pack, "复习清单\r\n" + marker + "\r\n"),
		["passed", "helped", "unrated", "review", "skipped", "remaining"]);
	await assert.rejects(() => phoneReview(pack, marker + "\n" + marker), /一份完整/);
	await assert.rejects(() => phoneReview(pack, marker + "X"), /完整/);
	await assert.rejects(() => phoneReview(pack, marker.slice(0, -1)), /顺序/);
	await assert.rejects(() => phoneReview(pack, "a".repeat(12000) + "\n" + marker), /完整/);
	await assert.rejects(() => phoneReview({ ...pack, questions: [...pack.questions].reverse() }, marker), /顺序/);
	await assert.rejects(() => phoneReview({ ...pack, title: "别的题单" }, marker), /顺序/);
	await assert.rejects(() => phoneReview({ ...pack, questions: [] }, marker), /只有资料/);
});

test("a phone review picks only exact local originals, even when filters, answers or order change", () => {
	const short = { ...sample, kind: "practice" as const, question: "### 第 1 题\n\n解释**并发**。", solution: "参考解" };
	const multi = { ...sample, context: "还有一个限制", correct: [1, 2], multiple: true };
	const pack = mobilePack("练习", [short, sample, multi], [], true, true);
	const refs = [{ course: "s", id: "f" }, { course: "s", id: "g" }, { course: "b", id: "h" }];
	const rows = [multi, short, sample];
	const stable = JSON.stringify([pack, refs, rows]);
	const result = matchPhoneReview(pack, ["helped", "passed", "remaining"], refs, rows);
	assert.equal(result[0]?.prompt, "第 1 题 解释并发。");
	assert.deepEqual(result.map(r => [r.id, r.position, r.label, r.remaining]),
		[["g", 1, "借助提示", false], ["f", 3, "未作答", true]]);
	assert.equal(JSON.stringify([pack, refs, rows]), stable);
	assert.deepEqual(matchPhoneReview(pack, ["passed", "passed", "passed"], refs, rows), []);
	assert.throws(() => matchPhoneReview(pack, ["review"], refs, rows), /数量/);
	assert.throws(() => matchPhoneReview(pack, ["review", "review", "review"], refs, []), /数量/);
	const all = ["review", "unrated", "skipped"] as const;
	assert.deepEqual(matchPhoneReview(pack, [...all], refs, [
		{ ...multi, correct: [0, 1] }, { ...short, solution: "更正" }, { ...sample, options: [...sample.options!].reverse() },
	]), []);
	assert.deepEqual(matchPhoneReview(pack, [...all], refs, [
		{ ...multi, context: "另一道题" }, { ...short, question: "过长".repeat(30000) }, { ...sample, question: "已改" },
	]), []);
	assert.deepEqual(matchPhoneReview(pack, [...all], refs, [sample, sample, short]).map(r => r.id), ["h"]);
	const ambiguous = mobilePack("练习", [sample, sample, short], [], false, false);
	assert.deepEqual(matchPhoneReview(ambiguous, [...all], refs, rows).map(r => r.id), ["g"]);
	const blind = mobilePack("不带参考", [multi], [], false, false);
	assert.deepEqual(matchPhoneReview(blind, ["review"], refs.slice(0, 1), [multi]).map(r => r.id), ["f"]);
});

test("a phone pack keeps original wording and explicit keys, never old attempts or source identifiers", () => {
	const rich = { ...sample, solution: "整数除法舍去小数。", previous: "旧答案", thinking: "不导出",
		readingThinking: "个人笔记", verdict: "批改", missClass: "猜测" };
	const pack = mobilePack("复习", [rich, {
		kind: "practice", question: "下列哪一项成立？\n\nA. 原文\nB. 另一个\n\n请说明理由。", solution: "A",
	}, { kind: "practice", question: "填空题：返回 ___。\n候选词：甲、乙" }], [{ title: "资料", text: "a\nb" }], true, true);
	const json = JSON.stringify(pack);
	assert.deepEqual(readPack(Buffer.from(json), "study.json"), pack);
	assert.doesNotMatch(json, /旧答案|不导出|个人笔记|批改|猜测|source|class-4|msg #42/);
	assert.deepEqual(pack.questions[0]!.choices, rich.options);
	assert.deepEqual(pack.questions[0]!.key, [2]);
	assert.equal(pack.questions[0]!.recallFirst, true);
	assert.equal(pack.questions[1]!.key, undefined);
	assert.equal(pack.questions[1]!.after, "请说明理由。");
	assert.equal(pack.questions[1]!.recallFirst, undefined);
	assert.equal(pack.questions[2]!.kind, "bank");
	assert.deepEqual(pack.questions[2]!.choices, ["甲", "乙"]);
	const hidden = mobilePack("小测", [rich], [], false, false);
	assert.equal(hidden.questions[0]!.recallFirst, undefined);
	assert.equal(hidden.questions[0]!.key, undefined);
	assert.equal(hidden.questions[0]!.solution, undefined);
	assert.equal(packFilename("C:\\tmp/编程?*"), "LearnH-C-tmp-编程.json");
});

test("a self-contained retry starts blind, preserves original order and can check a unique exact answer", () => {
	const q = retestProblem(sample);
	assert.equal(q.thinkFirst, true);
	assert.deepEqual(q.choices, sample.options);
	assert.equal(checkRetest(q, [], "3"), "correct");
	assert.equal(checkRetest(q, [], "C"), "compare", "cannot assume an answer letter before showing the choices");
	assert.equal(checkRetest(q, [], "3，因为取整数部分"), "compare");
	assert.equal(checkRetest(q, [], "4"), "compare", "never judge reasoning by keyword");
	assert.equal(checkRetest(q, [3], ""), "retry");
	assert.equal(checkRetest(q, [2], "因为是整数除法"), "correct");
	assert.equal(retestResponse(q, [2], "因为是整数除法"), "C、3\n因为是整数除法");
});

test("option-dependent questions and word banks remain visible, including trailing directions", () => {
	for (const question of [
		"下列代码中哪段会触发异常？", "错误的是（ ）", "请选择以下符合条件的答案。", "哪一个值符合条件？",
		"Which explanation is accurate?", "Choose a result.", "Read the following snippets.", "判断题：整数除法会四舍五入。",
	]) assert.equal(retestProblem({ ...sample, question }).thinkFirst, false, question);
	assert.equal(retestProblem({ ...sample, multiple: true }).thinkFirst, false);
	const practice = { ...sample, kind: "practice" as const, options: undefined, correct: undefined };
	const bank = retestProblem({ ...practice, question: "填空题：北京是中国的___。\n词库：城市、首都、乡镇" });
	assert.deepEqual(bank.choices, ["城市", "首都", "乡镇"]);
	assert.equal(bank.thinkFirst, false);
	const embedded = retestProblem({ ...practice, question: sample.question + "\n\nA、5\nB、6\nC、3\nD、4\n\n请简要说明理由。" });
	assert.deepEqual(embedded.choices, sample.options);
	assert.equal(embedded.thinkFirst, true);
	assert.equal(embedded.after, "请简要说明理由。");
	assert.equal(checkRetest(embedded, [2], ""), "compare", "no answer key is inferred from prose");
	assert.equal(retestProblem({ ...practice, question: "请说说你的理解。" }).thinkFirst, false);
});

test("multi-select uses exact sets and rejects malformed or missing answer keys", () => {
	const q = retestProblem({ ...sample, multiple: true, correct: [2, 3] });
	assert.equal(checkRetest(q, [3, 2], ""), "correct");
	assert.equal(retestResponse(q, [3, 2], ""), "C、3\nD、4");
	for (const wrong of [[2], [2, 3, 0], [3, 3]]) assert.equal(checkRetest(q, wrong, ""), "retry");
	for (const correct of [undefined, [], [0, 0], [1, 3], [-1], [5], [0.5]]) {
		assert.equal(checkRetest(retestProblem({ ...sample, correct }), [0], ""), "compare");
	}
	const duplicate = retestProblem({ ...sample, options: ["new", "same", "same"] });
	assert.equal(checkRetest(duplicate, [], "same"), "compare");
});

test("source links preserve the question anchor and a variation excludes prior answers, reasoning, verdicts and solutions", () => {
	assert.equal(retestSource(sample), "/chat/class-4#message-msg%20%2342");
	assert.equal(retestSource({ ...sample, messageId: "" }), "/chat/class-4");
	const text = variantDraft({ ...sample, context: "n 为整数", missClass: "execution", verdict: "评价",
		previous: "原课作答", last: { time: 100, answer: "新作答", outcome: "incorrect" }, thinking: "思路", solution: "旧解析" }, "换个条件", "重点检查步骤");
	assert.equal(text, "换个条件\n\n重点检查步骤\n\nn 为整数\n\n" + sample.question + "\n\n" + sample.options!.join("\n"));
	assert.equal(variantDraft(sample, "换个条件", undefined, true), "换个条件\n\n" + sample.question);
	assert.match(variantDraft({ ...sample, question: "哪一项成立？" }, "换个条件", undefined, true), /A、5/);
});
