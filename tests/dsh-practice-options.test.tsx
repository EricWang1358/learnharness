import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { LanguageProvider } from "../components/ui-language.tsx";
import { isPracticeFillBlank, parsePracticeOptions, practiceSelection } from "../src/core/practice-options.ts";
import { problemTool } from "../src/agent/tools/practice.ts";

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

test("code and display math can fill an explicitly labeled choice without losing examples or instructions", () => {
	const code = "```c\nprintf(\"C. inside the code\");\n\nreturn 1;\n```";
	const formula = "$$\n\\frac{1}{1+x}\n$$";
	const first = "A. 甲\n" + code;
	const second = "B.\n\n" + formula;
	const third = "C.\n~~~ts\nconst url = 'https://example.org';\n~~~";
	const q = ["哪项成立？", first, second, third, "", "请给出依据。"].join("\n");
	assert.deepEqual(parsePracticeOptions(q), {
		kind: "single", prompt: "哪项成立？", afterOptions: "请给出依据。",
		options: [first, second, third].map(label => ({ label, answer: label[0] })),
	});
	assert.equal(parsePracticeOptions("示例\n" + code + "\n" + formula), null);
	assert.equal(parsePracticeOptions("选择\nA. x\nB. y\n\n" + code)?.afterOptions, code);
	assert.equal(parsePracticeOptions("选择\nA. x\nB.\n```c\nreturn 1;"), null);
	assert.equal(parsePracticeOptions("选择\nA. x\nB.\n" + code + "\n还有一段文字。"), null);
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
		"选择题\nA. 一\n\nB. 二\n\nD. 四\n\n请选择。",
		"简答题：说明该函数返回 true or false 的条件。",
		"Explain why this function returns true or false.",
		"What is a true or false question?",
		"True or false values are booleans.",
		"简答题：为什么判断题难以考察代码设计能力？",
		"简答题：比较正误率指标与 F1 分数的区别。",
		"【简答题】讨论是非题设计中的干扰项。",
		"填空题：请判断正误并填入 ___。",
		"判断题\nA、对\nC、错",
	]) assert.equal(parsePracticeOptions(text), null, text);
});

test("explicit judge questions fall back to binary single-choice options when no A/B list is authored", () => {
	const zhStatement = "判断题：这个命题是否成立？请说明理由。";
	assert.deepEqual(parsePracticeOptions(zhStatement), {
		kind: "single",
		prompt: zhStatement,
		synthesized: true,
		options: [{ answer: "A", label: "A、正确" }, { answer: "B", label: "B、错误" }],
	});
	// Synthesized selections write the full label (bare "A" was ambiguous to
	// the grading model, which never saw authored options — Q109), and a
	// draft holding the full label is recognized back as that option.
	const synthesized = parsePracticeOptions(zhStatement)!;
	assert.equal(practiceSelection(synthesized, "").choose("A"), "A、正确");
	assert.equal(practiceSelection(synthesized, "A、正确\n理由").selected.has("A"), true);
	assert.equal(practiceSelection(synthesized, "A").selected.has("A"), true);
	for (const text of [
		"【判断题】TCP 是无连接协议。",
		"### 第 2 题 · 判断题\n\nHTTPS 默认使用 443 端口。",
		"正误：0 是偶数。",
		"判断正误：HTTP 是有状态协议。",
		"是非题：所有质数都是奇数。",
		"命题：0 是正数。（正误）",
		"判断题：如果 A、B 两点重合，距离是否为 0？",
		"判断题：以下代码输出是否为 1？\n```c\nA. x = 1;\nB. y = 2;\n```",
	]) {
		assert.deepEqual(parsePracticeOptions(text), {
			kind: "single",
			prompt: text,
			synthesized: true,
			options: [{ answer: "A", label: "A、正确" }, { answer: "B", label: "B、错误" }],
		}, text);
	}
	for (const text of [
		"True or false: Water boils at 100°C.",
		"Water boils at 100°C. (True or False)",
		"### Q2 · True or false\n\nTCP guarantees packet order.",
		"**True or false**: React hooks can run inside loops.",
	]) {
		assert.deepEqual(parsePracticeOptions(text), {
			kind: "single",
			prompt: text,
			synthesized: true,
			options: [{ answer: "A", label: "A. True" }, { answer: "B", label: "B. False" }],
		}, text);
	}
	assert.deepEqual(parsePracticeOptions("True or false：TCP 是面向连接的协议。")?.options, [
		{ answer: "A", label: "A、正确" },
		{ answer: "B", label: "B、错误" },
	]);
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
	const show = async (statement: string, retestMultiple?: boolean, attachments?: Array<{ snapshotId: string; caption?: string }>) => {
		const input = { statement, modelSolution: "PRIVATE SOLUTION", retestMultiple, attachments };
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
	await show("判断题：这个命题是否成立？请说明理由。");
	assert.equal(host.querySelector("[role=radiogroup]")?.getAttribute("aria-label"), "Single choice");
	assert.deepEqual(Array.from(host.querySelectorAll("[role=radio]"), el => el.textContent), ["A、正确", "B、错误"]);
	assert.match(host.textContent!, /判断题：这个命题是否成立？请说明理由。/);
	await click("A");
	assert.equal(field().textContent, "A、正确", "synthesized judge click writes the full label, not a bare letter");
	await click("B");
	assert.equal(field().textContent, "B、错误");
	await show("True or false: Water boils at 100°C.");
	assert.deepEqual(Array.from(host.querySelectorAll("[role=radio]"), el => el.textContent), ["A. True", "B. False"]);
	await click("B");
	assert.equal(field().textContent, "B. False");
	// 第80题 shape: a figure-referencing pose with no captured figure degrades
	// with an explicit notice (options still answerable); with an attachment
	// snapshot the notice is gone and the attachment strip renders.
	const figureStatement = "### 第 80 题 · 中等·单选题\n\n图中文字可能带来的安全问题是？\nA. 注入指令污染后续工具参数\nB. 一定降低费用\nC. 自动通过评测\nD. 无任何风险";
	await show(figureStatement);
	assert.ok(host.querySelector('[data-testid="problem-figure-missing"]'), "legacy nude figure pose shows the missing-figure notice");
	assert.equal(host.querySelectorAll("[data-practice-option]").length, 4);
	await click("A");
	assert.equal(field().textContent, "A");
	await show(figureStatement, undefined, [{ snapshotId: "a".repeat(64), caption: "图中文字" }]);
	assert.equal(host.querySelector('[data-testid="problem-figure-missing"]'), null);
	assert.ok(host.querySelector('[data-testid="problem-attachments"]'), "attached figure renders its strip");
	await show("程序输出为________。");
	assert.equal(host.querySelector("[data-practice-option]"), null);
	assert.equal(field().getAttribute("aria-placeholder"), "Type your answer…");
});


test("practice radios cycle with the arrows without submitting, stealing focus or erasing an explanation", async t => {
	const fixture = await mountPluginChrome({ activate() {} }, null);
	t.after(fixture.close);
	const sent: string[] = [];
	const { document } = fixture;
	const show = async (statement: string) => {
		await fixture.render(<LanguageProvider initial="zh">
			<PracticeDock key={statement} problemCallId="fixture" input={{ statement }} expanded
				onExpand={() => {}} onSubmit={text => sent.push(text)} />
		</LanguageProvider>);
	};
	const option = (key: string) => document.querySelector<HTMLButtonElement>('[data-practice-option="' + key + '"]')!;
	const field = () => document.querySelector<HTMLElement>('[role="textbox"]')!;
	const move = async (key: string, modifiers: Record<string, unknown> = {}) => {
		const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key, ...modifiers });
		await act(async () => { document.activeElement!.dispatchEvent(event); });
		return event.defaultPrevented;
	};
	await show("单选题\nA. 输出 1\nB. 输出 2\nC. 输出 3");
	assert.deepEqual(["A", "B", "C"].map(k => option(k).getAttribute("tabindex")), ["0", "-1", "-1"]);
	await act(async () => {
		field().focus();
		field().textContent = "先判断循环条件";
		field().dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	option("A").focus();
	for (const mod of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
		assert.equal(await move("ArrowDown", mod), false);
		assert.ok(document.activeElement === option("A"));
		assert.equal(document.querySelector('[aria-checked="true"]'), null);
	}
	for (const [key, letter] of [["ArrowDown", "B"], ["ArrowRight", "C"], ["ArrowDown", "A"], ["ArrowLeft", "C"],
		["ArrowUp", "B"], ["Home", "A"], ["End", "C"]] as const) {
		assert.equal(await move(key), true);
		assert.ok(document.activeElement === option(letter));
		assert.equal(option(letter).getAttribute("aria-checked"), "true");
		assert.equal(document.querySelectorAll('[role="radio"][tabindex="0"]').length, 1);
		assert.equal(option(letter).getAttribute("tabindex"), "0");
		assert.equal(field().textContent, letter + "\n先判断循环条件");
	}
	await fixture.click(option("B"));
	assert.ok(document.activeElement === field());
	assert.equal(field().textContent, "B\n先判断循环条件");
	await show("多选题\nA. 甲\nB. 乙");
	option("A").focus();
	assert.equal(await move("ArrowRight"), false);
	assert.equal(document.querySelector('[aria-checked="true"]'), null);
	await show("填空 ___\n备选词：甲、乙、丙");
	option("甲").focus();
	assert.equal(await move("ArrowRight"), true);
	assert.equal(field().textContent, "乙");
	assert.deepEqual(sent, []);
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

test("pose normalization appends canonical judge options to bare judge statements (Q109)", () => {
	const tool = problemTool({ problemActive: false });
	const prepared = tool.prepareArguments!({ statement: "判断题：数据不出域时，模型、日志都要落约定边界内。", mode: "discrimination", modelSolution: "对" }) as { statement: string };
	assert.match(prepared.statement, /A、正确\nB、错误$/);
	const authored = "判断题：命题成立吗？\nA、对\nB、错";
	const untouched = tool.prepareArguments!({ statement: authored, mode: "discrimination", modelSolution: "对" }) as { statement: string };
	assert.equal(untouched.statement, authored);
});

test("judge statement & answer normalization works without prepareArguments (Q109/Q122)", async () => {
	const { withJudgeOptionLines, normalizeJudgeAnswer } = await import("../src/core/practice-options.ts");
	const bare = "第 122 题 · 简单·判断题\nLangChain4j 适合 Java 技术栈把聊天模型、记忆、工具与 Spring Boot 集成。";
	const normalizedStatement = withJudgeOptionLines(bare);
	assert.match(normalizedStatement, /\nA、正确\nB、错误$/);
	assert.equal(withJudgeOptionLines(normalizedStatement), normalizedStatement, "idempotent");
	assert.equal(normalizeJudgeAnswer(bare, "A"), "A、正确");
	assert.equal(normalizeJudgeAnswer(normalizedStatement, "A"), "A、正确");
	assert.equal(normalizeJudgeAnswer(bare, "b\n因为 Spring 绑定太强"), "B、错误\n因为 Spring 绑定太强");
	assert.equal(normalizeJudgeAnswer(bare, "对"), "A、正确");
	assert.equal(normalizeJudgeAnswer(normalizedStatement, "A、正确"), "A、正确");
	assert.equal(normalizeJudgeAnswer(normalizedStatement, "B、错误"), "B、错误");
	assert.equal(normalizeJudgeAnswer(bare, "错"), "B、错误");
	assert.equal(normalizeJudgeAnswer(bare, "√"), "A、正确");
	assert.equal(normalizeJudgeAnswer(bare, "×"), "B、错误");
	assert.equal(normalizeJudgeAnswer("True or false: TCP is connectionless.", "B"), "B. False");
	// Ordinary single-choice or prose starting with a letter never rewrites.
	assert.equal(normalizeJudgeAnswer(choice, "A"), "A");
	assert.equal(normalizeJudgeAnswer("简答题：什么是线程池？", "A 开头不是一个有效答案"), "A 开头不是一个有效答案");
});

test("typing a bare letter into PracticeDock on a judge question submits explicit wording", async t => {
	const fixture = await mountPluginChrome({ activate() {} }, null);
	t.after(fixture.close);
	const sent: string[] = [];
	const statement = "第 122 题 · 简单·判断题\nLangChain4j 适合 Java 技术栈把聊天模型、记忆、工具与 Spring Boot 集成。";
	await fixture.render(<LanguageProvider initial="zh">
		<PracticeDock key={statement} problemCallId="judge-type" input={{ statement }} expanded
			onExpand={() => {}} onSubmit={text => sent.push(text)} />
	</LanguageProvider>);
	const field = fixture.document.querySelector<HTMLElement>('[role="textbox"]')!;
	await act(async () => {
		field.textContent = "A";
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	const btn = fixture.document.querySelector<HTMLButtonElement>('[data-testid="practice-send"]')!;
	await fixture.click(btn);
	assert.deepEqual(sent, ["A、正确"]);
});

test("clicking A on an option-augmented judge statement writes full label into draft and submits it", async t => {
	const { withJudgeOptionLines } = await import("../src/core/practice-options.ts");
	const fixture = await mountPluginChrome({ activate() {} }, null);
	t.after(fixture.close);
	const sent: string[] = [];
	const bare = "第 122 题 · 简单·判断题\nLangChain4j 适合 Java 技术栈把聊天模型、记忆、工具与 Spring Boot 集成。";
	const statement = withJudgeOptionLines(bare);
	await fixture.render(<LanguageProvider initial="zh">
		<PracticeDock key={statement} problemCallId="judge-click" input={{ statement }} expanded
			onExpand={() => {}} onSubmit={text => sent.push(text)} />
	</LanguageProvider>);
	const optionA = fixture.document.querySelector<HTMLElement>('[data-practice-option="A"]')!;
	await fixture.click(optionA);
	assert.equal(fixture.document.querySelector('[role="textbox"]')?.textContent, "A、正确");
	const btn = fixture.document.querySelector<HTMLButtonElement>('[data-testid="practice-send"]')!;
	await fixture.click(btn);
	assert.deepEqual(sent, ["A、正确"]);
});

test("server validatePracticeInput normalizes bare A even from unpatched clients and legacy bare poses (Q109/Q122)", async () => {
	const { validatePracticeInput } = await import("../src/server/dsh-practice.ts");
	for (const statement of [
		"### 第 109 题 · 简单·判断题\n\n数据不出域时，模型、日志、嵌入存储都要落在约定边界内。",
		"### 第 109 题 · 简单·判断题\n\n数据不出域时，模型、日志、嵌入存储都要落在约定边界内。\nA、正确\nB、错误",
	]) {
		const messages = [{
			id: "pose-1", role: "assistant", api: "dsh", provider: "magpie", model: "test", stopReason: "toolUse",
			timestamp: Date.now(),
			content: [{ type: "toolCall", id: "call-judge-1", name: "problem", arguments: { statement, mode: "discrimination" } }],
		}, {
			id: "res-1", role: "toolResult", toolCallId: "call-judge-1", toolName: "problem", isError: false,
			content: [{ type: "text", text: "Problem posed" }], timestamp: Date.now(),
		}];
		const record = { kind: "practice", messages } as unknown as Parameters<typeof validatePracticeInput>[0];
		const appended = validatePracticeInput(record, { type: "thinking", problemCallId: "call-judge-1", text: "A" });
		assert.equal(appended.length, 1);
		const m = appended[0] as { content: string; details: { text: string } };
		assert.equal(m.content, "Your thinking:\nA、正确");
		assert.equal(m.details.text, "A、正确");
	}
});
