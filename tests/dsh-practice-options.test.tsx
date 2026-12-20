import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { LanguageProvider } from "../components/ui-language.tsx";
import { isPracticeFillBlank, parsePracticeOptions, practiceSelection } from "../src/core/practice-options.ts";

const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { PracticeDock } = await import("../components/practice-dock.tsx");
const { ConcludeCard } = await import("../components/practice-cards.tsx");
const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = prefix;

const stem = "【单选题】若 n 的值为 10，循环结束后 i 的值为（ ）";
const labels = ["A、5", "B、6", "C、4", "D、3"];
const choice = [stem, ...labels].join("\n");

test("DSH preserves authored practice labels and order in Chinese Word and Markdown layouts", () => {
	for (const join of ["\n", "  \r\n\r\n", "　", ""]) {
		const prompt = join ? stem : "1、循环的执行结果为3分";
		assert.deepEqual(parsePracticeOptions([prompt, ...labels].join(join)), {
			kind: "single", prompt,
			options: labels.map(label => ({ answer: label[0], label })),
		});
	}
	assert.deepEqual(parsePracticeOptions("判断题。2分A、√B、×")?.options.map(o => o.answer), ["A", "B"]);
	assert.deepEqual(parsePracticeOptions(choice.replaceAll("\n", "\\n")), parsePracticeOptions(choice));
	assert.deepEqual(parsePracticeOptions("关于 C、C++ 的选择题：A. 甲 B. 乙")?.options.map(o => o.answer), ["A", "B"]);
	const source = "选择题\n```c\nA. a = 1;\nB. b = 2;\n```\n\n- **Ａ．** `i++`\n- **Ｂ．** $n/3$";
	const parsed = parsePracticeOptions(source);
	assert.equal(parsed?.prompt, source.split("\n\n")[0]);
	assert.deepEqual(parsed?.options, [{ answer: "A", label: "**Ａ．** `i++`" }, { answer: "B", label: "**Ｂ．** $n/3$" }]);
});

test("directions stay outside the button list, including repeated letters, Markdown and extra line breaks", () => {
	const prompt = "### 第 1 题 · 单选题\n\n选择正确的结果。";
	const rows = ["A. 1", "B. 2", "C. 3", "D. 4"];
	for (const [gap, instruction] of [
		["\n\n", "请选择答案，并简要说明理由。"],
		["\n", "请从 A、B、C、D 中选择一项。"],
		["\r\n", "**作答要求**：写出推理。"],
		["\r\n \r\n", "给出依据。\n\n保留两位小数。"],
		["\n", "Please select one answer."],
	] as const) {
		const statement = [prompt, ...rows].join("  \n") + gap + instruction;
		assert.deepEqual(parsePracticeOptions(statement), {
			kind: "single", prompt, options: rows.map(label => ({ answer: label[0], label })), afterOptions: instruction,
		});
	}
	const escaped = "多选题\\nA. 甲\\nB. 乙\\nC. 丙\\n\\n请说明理由。";
	assert.equal(parsePracticeOptions(escaped)?.afterOptions, "请说明理由。");
	assert.equal(parsePracticeOptions(escaped)?.kind, "multiple");
	assert.deepEqual(parsePracticeOptions("判断题\nA、对\n\nB、错\n\n理由是什么？")?.options.map(o => o.answer), ["A", "B"]);
	const bank = parsePracticeOptions("填空 ___\n**候选词：** 甲、乙、丙\n请选择一个词。");
	assert.equal(bank?.kind, "bank");
	assert.equal(bank?.afterOptions, "请选择一个词。");
	assert.deepEqual(bank?.options.map(o => o.answer), ["甲", "乙", "丙"]);
});

test("no invented choices for plain blanks, code, formulas, partial lists or ambiguous prose", () => {
	assert.ok(isPracticeFillBlank("程序的输出结果为________。"));
	for (const text of [
		"程序的输出结果为________。", "填空题：这里应该填什么？", "选择题\nA、1\nC、3",
		"选择题\nA、\nB、2", "选择题\nA. x\nB. y\nA. z", "示例：`A. foo B. bar`", "计算 $A. x B. y$",
		"阅读程序\n```c\nA. foo\nB. bar\n```", "Explain A. Smith and B. Jones.",
		"选择题\nA. [a](https://example.org)\nB. other", "选择题\nA. first\nB. last\n解释原因。",
		"填空 ___，备选词：1/2、3/4", "填空 ___，备选词：x、x",
		"填空 ___\n备选词：甲、乙\n丙、丁", "简答题：解释流式输出。\n\n请举例。",
		"选择题\nA. 一\n\nB. 二\n\nD. 四\n\n请选择。", "判断题：这个命题是否成立？请说明理由。",
	]) assert.equal(parsePracticeOptions(text), null, text);
});

test("a click updates only the answer line of the existing editable draft", () => {
	const single = parsePracticeOptions(choice)!;
	assert.equal(practiceSelection(single, "先做整数除法").choose("C"), "C\n先做整数除法");
	assert.equal(practiceSelection(single, "C\n保留这行\n和下一行").choose("B"), "B\n保留这行\n和下一行");
	assert.equal(practiceSelection(single, "C\n").choose("A"), "A\n");
	const multi = parsePracticeOptions("【多选】哪些正确？ (A) 甲 (B) 乙 (C) 丙")!;
	assert.equal(multi.kind, "multiple");
	assert.equal(practiceSelection(multi, "C").choose("A"), "A、C");
	assert.equal(practiceSelection(multi, "a,c\n理由").choose("C"), "A\n理由");
	assert.equal(practiceSelection(multi, "A").choose("A"), "");
	const fill = parsePracticeOptions("填空题：循环语句是 ___。\n备选词：for、if、switch")!;
	assert.equal(fill.kind, "bank");
	assert.equal(practiceSelection(fill, "if").choose("for"), "for");
});

test("DSH option clicks edit the native field, restore focus and wait for explicit submission", async t => {
	const fixture = await mountPluginChrome({ activate() {} }, null);
	t.after(fixture.close);
	const host = fixture.document.body;
	const sent: string[] = [];
	const show = async (statement: string, retestMultiple?: boolean) => {
		const input = { statement, modelSolution: "PRIVATE SOLUTION", retestMultiple };
		await fixture.render(<LanguageProvider initial="en">
			<PracticeDock key={statement} problemCallId="p" input={input} retestProgress={retestMultiple ? "1 / 2" : undefined}
				expanded onExpand={() => {}} onSubmit={text => sent.push(text)} />
		</LanguageProvider>);
		assert.doesNotMatch(host.textContent!, /PRIVATE SOLUTION/);
	};
	const field = () => host.querySelector<HTMLElement>('[role="textbox"]')!;
	const click = async (answer: string) => {
		const button = host.querySelector<HTMLButtonElement>('[data-practice-option="' + answer + '"]')!;
		assert.ok(button, answer);
		await act(async () => { button.focus(); button.click(); });
		assert.equal(document.activeElement, field());
		assert.equal(button.getAttribute("aria-checked"), "true");
	};
	await show(choice);
	assert.equal(host.querySelector("[role=radiogroup]")?.getAttribute("aria-label"), "Single choice");
	assert.deepEqual(Array.from(host.querySelectorAll("[role=radio]"), el => el.textContent), labels);
	assert.equal(host.textContent!.split("C、4").length, 2, "each option appears once");
	await click("B");
	await click("C");
	assert.equal(field().textContent, "C");
	assert.deepEqual(sent, []);
	const enter = new window.Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperty(enter, "key", { value: "Enter" });
	await act(async () => { field().dispatchEvent(enter); });
	assert.deepEqual(sent, ["C"]);
	assert.equal(field().textContent, "");
	assert.equal(host.querySelector('[aria-checked="true"]'), null);
	await show("多选题\nA. 一\nB. 二\nC. 三\n\n请说明理由。");
	assert.equal(host.textContent!.split("请说明理由。").length, 2);
	assert.doesNotMatch(host.querySelector('[role="group"]')!.textContent!, /请说明理由/);
	await click("C");
	await click("A");
	assert.equal(host.querySelectorAll('[role="checkbox"][aria-checked="true"]').length, 2);
	assert.equal(field().textContent, "A、C");
	await show("哪些做法能让失败批次安全重试？\nA. 按业务键更新\nB. 跳过失败记录\nC. 回滚整个事务", true);
	await click("A");
	await click("C");
	assert.equal(field().textContent, "A、C");
	assert.equal(host.querySelectorAll('[role="checkbox"][aria-checked="true"]').length, 2);
	await show("填空：请选择 ___。\n备选词：甲、乙\n\n每个词使用一次。");
	await click("乙");
	assert.equal(field().textContent, "乙");
	await show("程序输出为________。");
	assert.equal(host.querySelector("[data-practice-option]"), null);
	assert.equal(field().getAttribute("aria-placeholder"), "Type your answer…");
});


test("reopening Practice Details retries a failed topic read and reuses the successful names", async t => {
	let reads = 0;
	const f = await mountPluginChrome({ activate() {} }, null, { fetch: async (url, init) => {
		assert.equal(String(url), "/api/graph");
		assert.equal(init?.method ?? "GET", "GET");
		reads++;
		if (reads === 1) return Response.json({ error: "synthetic unavailable graph" }, { status: 503 });
		if (reads === 2) throw new Error("synthetic disconnected graph");
		return Response.json({ nodes: [{ id: "n_practice_fixture", name: "Recursion" }] });
	} });
	t.after(f.close);
	const part = {
		type: "tool-conclude", state: "output-available", toolCallId: "conclusion", input: { outcome: "solved" },
		problemInput: { mode: "recall", target: ["n_practice_fixture"] },
	} as const;
	await f.render(<><ConcludeCard part={part} /><ConcludeCard part={{ ...part, toolCallId: "another-conclusion" }} /></>);
	const controls = f.document.querySelectorAll<HTMLElement>('[data-testid="metadata-toggle"]');
	assert.equal(controls.length, 2);
	const [first, second] = [...controls];
	const box = () => f.document.querySelector('[data-testid="metadata-box"]');
	assert.equal(reads, 0, "topic names are lazy");
	for (let attempt = 1; attempt <= 2; attempt++) {
		first!.focus();
		await f.click(first!);
		assert.match(box()?.textContent ?? "", /n_practice_fixture/, "failed lookup preserves the raw topic id");
		assert.equal(reads, attempt, "only an explicit open attempts a lookup");
		await f.click(first!);
		assert.equal(box(), null);
		assert.ok(f.document.activeElement === first, "closing does not move keyboard focus");
		assert.equal(reads, attempt, "closing does not start a retry");
	}
	await f.click(first!);
	assert.equal(reads, 3);
	assert.match(box()?.textContent ?? "", /Recursion/);
	assert.doesNotMatch(box()?.textContent ?? "", /n_practice_fixture/);
	await f.click(first!);
	await f.click(second!);
	assert.match(box()?.textContent ?? "", /Recursion/);
	assert.equal(reads, 3, "a successful map remains shared across cards");
});
