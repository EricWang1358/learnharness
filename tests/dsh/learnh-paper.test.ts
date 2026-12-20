import test from "node:test";
import assert from "node:assert/strict";
import { documentBytes, paperText } from "../../integrations/dsh-go-learnh/editor/paper-file.js";
import { parsePapers, paperQuestion, type PaperEntry } from "../../integrations/dsh-go-learnh/editor/paper.js";
import { parseBatch, stripLabel } from "../../integrations/dsh-go-learnh/editor/import.js";
import { readPortableFile } from "../../integrations/dsh-go-learnh/editor/portable.js";
import { readPack } from "../../integrations/dsh-go-learnh/lib/pack.js";
import { offlineDocument } from "../../integrations/dsh-go-learnh/player/document.js";
import { examSource, examXml, wordArchive } from "./learnh-word-fixture.ts";

function valid(entry: PaperEntry | undefined) {
	assert.ok(entry?.item, entry?.error || "Expected a parsed question");
	return entry;
}

test("paper imports split by paper then section, keep printed answers for review and trust only on request", () => {
	const papers = parsePapers(examSource);
	assert.equal(papers.length, 2);
	assert.deepEqual(papers.map(p => p.entries.length), [5, 2]);
	const [a, b] = [papers[0]!.entries.map(valid), papers[1]!.entries.map(valid)] as const;
	assert.deepEqual(a.map(row => row.section), ["单选题", "单选题", "判断题", "简答题", "简答题"]);
	assert.equal(a[0]!.item.kind, "single");
	assert.deepEqual(a[0]!.item.choices, ["3", "6", "9", "无法判断"]);
	assert.deepEqual(paperQuestion(a[0]!).key, undefined);
	assert.match(paperQuestion(a[0]!).solution!, /未核对.*C$/);
	assert.deepEqual(paperQuestion(a[0]!, true).key, [2]);
	assert.deepEqual(paperQuestion(a[0]!).key, undefined);
	assert.deepEqual(paperQuestion(a[2]!, true).key, [1]);
	assert.match(a[3]!.item.solution!, /队尾/);
	assert.match(a[4]!.warnings.join(""), /循环语句/);
	assert.deepEqual(paperQuestion(b[0]!, true).key, [0, 2]);
	assert.equal(paperQuestion(b[1]!, true).solution, "队列");
});

test("practice options and paper imports preserve literal operators and paired emphasis markers", () => {
	for (const code of ["**", "__", "**ptr", "****", "__init__", "**bold**"]) {
		assert.equal(stripLabel("B、" + code, 1), code);
		assert.equal(stripLabel("**B.** " + code, 1), code);
		assert.equal(stripLabel("__B__、" + code, 1), code);
	}
	const line = "以下哪项是幂运算符？3分A、//B、/*C、*/D、**\n答案：D";
	assert.deepEqual(parseBatch(line)[0]!.choices, ["//", "/*", "*/", "**"]);
	assert.deepEqual(paperQuestion(valid(parsePapers("1、" + line)[0]!.entries[0]), true).key, [3]);
});

test("do not silently grade incomplete code, misnumbered items or missing labels", () => {
	const [paper] = parsePapers("单选题1、for(i=1; i 的循环有几次？3分A、1B、2\n答案：B\n3、几次？3分A、2B、3\n答案：A\n4、缺项？\n答案：D");
	assert.ok(paper!.entries.every(entry => entry.warnings.length));
	for (const entry of paper!.entries) assert.equal(paperQuestion(valid(entry), true).key, undefined);
	assert.equal(valid(paper!.entries[2]).item.kind, "write");
	assert.equal(valid(paper!.entries[2]).item.solution, "D");
});

test("the reader ignores structural markers inside code and keeps shared material within its own paper", () => {
	const [a, b] = parsePapers([
		"第1卷", "依据材料 X 作答", "1. 第一条输出是什么？", "~~~txt", "2. 假题号", "答案：打印内容", "第2卷", "~~~",
		"答案：", "3.14", "2. 描述输出格式", "答案：一行。",
		"第2卷", "第1题 自由回答", "参考答案：", "第一行", "  第二行",
	].join("\r\n"));
	assert.equal(a!.entries.length, 2);
	assert.equal(valid(a!.entries[0]).item.solution, "3.14");
	assert.match(valid(a!.entries[0]).item.prompt, /答案：打印内容/);
	assert.equal(valid(a!.entries[1]).item.context, "依据材料 X 作答");
	assert.equal(b!.entries.length, 1);
	assert.equal(valid(b!.entries[0]).item.context, undefined);
	assert.equal(valid(b!.entries[0]).item.solution, "第一行\n  第二行");
});

test("long exams can be selected in batches, invalid entries are explicit, unsafe ambiguity fails early", () => {
	const paper = parsePapers(Array.from({ length: 245 }, (_, i) => (i + 1) + "、第几题？\n答案：" + (i + 1)).join("\n"))[0]!;
	assert.equal(paper.entries.length, 245);
	assert.equal(valid(paper.entries.at(-1)).item.solution, "245");
	const rows = parsePapers("1、" + "x".repeat(6100) + "\n2、可以读\n答案：行")[0]!.entries;
	assert.match(rows[0]!.error!, /题干/);
	assert.equal(valid(rows[1]).item.solution, "行");
	for (const bad of ["没有题号", "1、忘记\n~~~", "答案：B\n1、题号", "1、测试\n答案汇总\n1.A 2.B", "1、" + "a".repeat(321000)]) {
		assert.throws(() => parsePapers(bad));
	}
});

test("a Word member verifies compression, declared size, CRC and path, without expanding other entries", async () => {
	const source = examXml();
	for (const options of [{}, { stored: true }, { descriptor: false }]) {
		const docx = wordArchive(source, options);
		assert.equal(new TextDecoder().decode(await documentBytes(docx)), source);
	}
	const bytes = wordArchive(source);
	const central = bytes.readUInt32LE(bytes.length - 6);
	for (const pos of [0, 6, 35, central + 10, central + 16, central + 24, central + 46, bytes.length - 6]) {
		const damaged = Buffer.from(bytes);
		damaged[pos] = damaged[pos]! ^ 1;
		await assert.rejects(documentBytes(damaged));
	}
	for (const invalid of [wordArchive(source, { name: "../word/document.xml" }), Buffer.from("PK"), bytes.subarray(0, -1)]) {
		await assert.rejects(documentBytes(invalid));
	}
	const oversized = wordArchive("a".repeat(3 * 1024 * 1024 + 1));
	await assert.rejects(documentBytes(oversized), /太大/);
	oversized.writeUInt32LE(64, oversized.readUInt32LE(oversized.length - 6) + 24);
	await assert.rejects(documentBytes(oversized));
});

test("plain text must have a known encoding and an allowed file type", async () => {
	assert.equal(await paperText(new File([examSource], "复习.TXT")), examSource);
	assert.equal(await paperText(new File([new Uint8Array([255, 254, 65, 0])], "sample.md")), "A");
	await assert.rejects(paperText(new File([new Uint8Array([0xff])], "a.txt")), /编码/);
	await assert.rejects(paperText(new File(["1、原题"], "sample.docm")), /请选择/);
});

test("portable pages restore the bounded data only, including escaped markup, code, and Unicode", async () => {
	const read = (body: string | Uint8Array<ArrayBuffer>, name = "讲义.HTML") =>
		readPortableFile(new File([body], name));
	const marker = '<div hidden id="payload">';
	const shell = marker + "__LEARNH_DATA__</div>";
	const value = "</div><script>alert(1)</script> 🌙 $& $1 " + "<>".repeat(120000);
	const pack = readPack(Buffer.from(value), "算法.txt");
	const page = offlineDocument(shell, pack);
	assert.ok(page.length > 1024 ** 2);
	assert.ok(!page.includes("<script>"));
	assert.deepEqual(await read(page), pack);
	assert.deepEqual(await read(JSON.stringify(pack), "学习.json"), pack);
	for (const damaged of [page + page, page.slice(0, -2), page.replace(marker, marker + "&#x20;"),
		page.replace(marker, marker + "<p>"), page.replace(marker, marker + "{"), "{}", new Uint8Array([255])]) {
		await assert.rejects(read(damaged));
	}
	await assert.rejects(read(page, "dummy.svg"));
	await assert.rejects(read(new Uint8Array(7 * 1024 ** 2 + 1)));
	await assert.rejects(read(new Uint8Array(1024 ** 2 + 1), "oversize.json"));
});
