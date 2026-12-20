import test from "node:test";
import assert from "node:assert/strict";
import { parseBatch, stripLabel } from "../../integrations/dsh-go-learnh/editor/import.js";
import { readReviewFile, reviewLine } from "../../integrations/dsh-go-learnh/editor/review-file.js";
import { FORMAT, VERSION, normalizePack } from "../../integrations/dsh-go-learnh/lib/pack.js";

test("review TXT reads one final code, discards notes and refuses malformed or ambiguous files", async () => {
	const code = "LearnH-1 " + "4".repeat(64) + " SRHUPN";
	const file = (text: string) => new File([text], "复习清单.TXT");
	assert.equal(await readReviewFile(file("\ufeff无关的私密笔记\r\n" + code + "\r\n")), code);
	assert.equal(reviewLine("作答清单\r" + code + " "), code);
	for (const bad of [code + "\r\n" + code, code + "\nfooter", code + "R".repeat(195), code + "Z",
		"前缀" + code, "x".repeat(12000) + "\n" + code]) {
		assert.throws(() => reviewLine(bad), /完整清单/);
	}
	await assert.rejects(readReviewFile(new File([code], "probe.html")), /12 KiB/);
	await assert.rejects(readReviewFile(new File([new Uint8Array([255, 0]), "\n" + code], "bad.txt")), /UTF-8/);
	const large = file("字".repeat(4097));
	large.arrayBuffer = () => { throw new Error("Do not read oversized text"); };
	await assert.rejects(readReviewFile(large), /12 KiB/);
});

test("editor recognizes explicit original keys while preserving paragraphs, examples and source explanations", () => {
	const questions = parseBatch([
		"单选题\n\n客户端应该怎么重试？\nA. 换编号\nB. 保留编号\n\n请说明理由。\n答案：B\n解析：避免重复。",
		"多选题\n\n选出素数。\n- A、2\n- B、4\n- C、7\n答案：C、A\n提示：检查因数。",
		"填空题：循环可用 ___。\n候选词：for、if\n答案：for",
		"请解释为什么会并发写入。\n参考答案：锁范围太小。\n要检查释放时刻。",
	].join("\r\n---\r\n"));
	const result = normalizePack({ format: FORMAT, version: VERSION, title: "手机复习", questions }).questions;
	assert.deepEqual(result.map(q => q.kind), ["single", "multiple", "bank", "write"]);
	assert.deepEqual(result.map(q => q.key), [[1], [0, 2], [0], undefined]);
	assert.equal(result[0]!.after, "请说明理由。");
	assert.deepEqual(result[0]!.choices, ["换编号", "保留编号"]);
	assert.equal(result[0]!.solution, "避免重复。");
	assert.equal(result[1]!.hint, "检查因数。");
	assert.equal(result[3]!.solution, "锁范围太小。\n要检查释放时刻。");
	assert.equal(stripLabel("Ａ．4", 0), "4");
	assert.equal(stripLabel("A + B", 0), "A + B");
});

test("pasted code and ambiguous answers do not become local grading rules", () => {
	const code = "输出什么？\n~~~txt\nA. 示例\nB. 仍是示例\n---\n答案：C\n~~~";
	assert.deepEqual(parseBatch(code), [{ kind: "write", prompt: code }]);
	for (const answer of ["B because it amortizes cost", "A、B", "B 和 A", "C", "A 或 B 都算对"]) {
		const [item] = parseBatch("题干\nA. 甲\nB. 乙\n答案：" + answer);
		assert.equal(item!.key, undefined);
		assert.equal(item!.solution, answer);
	}
	assert.throws(() => parseBatch("~~~\n未闭合"), /代码块/);
	assert.throws(() => parseBatch("题目1\n答案：x\n题目2\n答案：y"), /重复字段/);
	assert.throws(() => parseBatch("题干\n---\n答案：x"), /缺少题干/);
	assert.throws(() => parseBatch("Q\n---\n".repeat(201)), /200/);
});

test("pasted programming answers keep code fences and accept only a separate, explicit key", () => {
	const one = "~~~js\nreturn 1;\n~~~";
	const two = "~~~txt\n答案：A\n---\nC. within an example\n~~~";
	const [item] = parseBatch(["选出带有文字输出的选项", "A.", one, "B.", two, "答案：B"].join("\n"));
	assert.equal(item!.kind, "single");
	assert.deepEqual(item!.choices?.map(choice => choice.trim()), [one, two]);
	assert.deepEqual(item!.key, [1]);
});
