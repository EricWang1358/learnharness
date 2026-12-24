import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { probeExplainTool, probeQuizTool } from "../src/agent/tools.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { LessonCall, QuestionBatch } from "../src/core/contracts/dsh-classroom.ts";
import { activeProblemOf, newThinkingMessage, type LhMessage } from "../src/core/native-messages.ts";
import { caseMaterialOf } from "../src/core/question-core.ts";
import { projectSessionEvidence } from "../src/core/session-evidence.ts";
import { parseQuestionInput } from "../src/core/tool-parts.ts";
import { previousMaterial, withCaseMaterial } from "../src/server/dsh-case.ts";
import { createPracticeLane, practiceToolResults } from "../src/server/dsh-practice.ts";
import { questionStep, reconcileBatch, stepMessages } from "../src/server/dsh-questions.ts";
import { LanguageProvider } from "../components/ui-language.tsx";

const passage = "三次请求依次到达。\n\n~~~js\nconst ids = [2, 2, 3]\n~~~";
const quiz = {
	question: "去重后有几项？", options: [{ label: "两项" }, { label: "三项" }],
	correctAnswer: "两项", explanation: "PRIVATE EXPLANATION", caseMaterial: passage,
};
const written = {
	question: "补全缺失的去重步骤。", details: "保留首次出现的顺序。",
	correctAnswer: "PRIVATE SOLUTION", caseMaterial: "@previous",
};
function call(seq: number, name: string, input: unknown): LessonCall {
	const callId = "reused-id";
	return { seq, name, input, callId, owner: {
		id: "assistant-" + seq, timestamp: seq, provider: "synthetic", model: "fixture", parts: [{ type: "call", callId }],
	} };
}
function batch(seq: number, name: string, input: unknown): QuestionBatch {
	return { questions: [call(seq, name, input)], companions: [] };
}

test("DSH case parts can switch formats and resume with the same material without expanding model history", async () => {
	const history: LhMessage[] = [];
	const choice = withCaseMaterial(probeQuizTool, () => history);
	const free = withCaseMaterial(probeExplainTool, () => history);
	assert.equal(Object.keys(choice.parameters.properties)[0], "caseMaterial");
	assert.equal(choice.parameters.properties.caseMaterial.type, "string");
	assert.match(choice.parameters.properties.question.description, /selecting options/);
	assert.doesNotMatch(choice.description, /call recall/);
	assert.doesNotMatch(JSON.stringify(probeQuizTool.parameters.properties.question), /selecting options/);
	for (const tool of [choice, free]) assert.match(tool.description, /"caseMaterial":.*"question":"<first part only>"/);
	assert.ok(!choice.parameters.required.includes("caseMaterial"));
	assert.ok(!("caseMaterial" in probeQuizTool.parameters.properties));
	const args = validateToolArguments(choice, { type: "toolCall", id: "first", name: "probe", arguments: quiz });
	assert.equal(caseMaterialOf(args), passage);
	assert.ok((await choice.execute("first", args)).terminate);
	const missing = await free.execute("bad", written);
	assert.ok(missing.isError);
	assert.match(JSON.stringify(missing.content), /retry.*caseMaterial/i);
	const first = questionStep(batch(1, "probe", quiz));
	history.push(first.message);
	assert.ok((await free.execute("second", written)).terminate);
	const nextBatch = batch(2, "recall", written);
	const second = questionStep(nextBatch, history);
	history.push(second.message);
	assert.equal(written.caseMaterial, "@previous");
	assert.equal(caseMaterialOf(parseQuestionInput("recall", second.calls[0]!.input)), passage);
	const restored = reconcileBatch(structuredClone(nextBatch), JSON.parse(JSON.stringify(history)));
	assert.equal(caseMaterialOf(restored.calls[0]!.input), passage);
	const evidence = projectSessionEvidence({ messages: history } as ChatRecord);
	assert.equal(evidence?.events.at(-1)?.context, passage + "\n\n" + written.details);
	assert.doesNotMatch(JSON.stringify(evidence?.events), /PRIVATE/);
	for (const name of ["quiz", "explain"]) {
		const input = { ...(name === "quiz" ? quiz : written), type: "check", nodeId: "dedup", caseMaterial: "@previous" };
		const part = questionStep(batch(history.length + 1, name, input), history);
		assert.equal(caseMaterialOf(part.calls[0]?.input), passage);
		history.push(part.message);
	}
	const standalone = questionStep(batch(5, "recall", { ...written, caseMaterial: undefined }), history);
	history.push(standalone.message);
	assert.equal(caseMaterialOf(standalone.calls[0]?.input), undefined);
	assert.ok((await free.execute("later", written)).isError, "an ordinary question ends the case");
	assert.ok((await free.execute("new", { ...written, caseMaterial: "新的材料" })).terminate);
});

test("a combined Flash statement can be separated at explicit headings, never at numbers, code or retest text", async () => {
	const lane = createPracticeLane(() => []);
	const tool = lane.tools.find(t => t.name === "problem")!;
	assert.equal(Object.keys(tool.parameters.properties)[0], "caseMaterial");
	assert.match(tool.description, /"caseMaterial":.*"statement":"<first part only>"/);
	const prepare = (statement: string, caseMaterial?: string) => {
		const input = { statement, mode: "composition", modelSolution: "solution", ...(caseMaterial !== undefined && { caseMaterial }) };
		const prepared = tool.prepareArguments!(input) as typeof input;
		assert.equal(input.statement, statement, "provider input is immutable");
		return prepared;
	};
	const fence = "```";
	const code = fence + "c\n/*\n**第 1 小问**：这是代码注释\n*/\nint n=1;\nprintf(\"%d\\n\", n++);\n" + fence;
	const material = "**公共题干**（本组小问都基于下面这段代码）\n\n" + code + "\n\n";
	const task = "**第 1 小问**：依次写出打印的结果和 n 的最终值。";
	const combined = material + task;
	for (const [shared, question] of [
		[material, task],
		["### 共用材料\r\n\r\n" + passage + "\r\n\r\n", "### 第１问\r\n判断程序的运行结果。"],
		["【公共题干】假设一条消息到达两次。\n", "【第一问】写出结果。"],
		["共用材料：以下为输入数据。\n\n", "第1问：计算平均值。"],
		["**共用材料：**读取下列代码。\n" + code + "\n", "**第1问：**这段代码输出什么？"],
	] as const) {
		const parsed = prepare(shared + question);
		assert.equal(parsed.caseMaterial, shared);
		assert.equal(parsed.statement, question);
		assert.equal(parsed.caseMaterial + parsed.statement, shared + question);
	}
	for (const original of [
		"例题\n" + combined, "第 1 问：解释题干。\n\n" + combined,
		"普通代码题\n" + code + "\n\n" + task, "公共题干是指什么？\n" + task,
		"**公共题干**\n\n" + task, material + "**第1小问**：", material + "1. 写出结果。", material + "第2问：证明。",
		material + "第1问的是这个吗？", material + "~~~\n" + task + "\n~~~", material + "$$\n" + task + "\n$$",
		material + fence + "python\n" + task,
	]) {
		const untouched = prepare(original);
		assert.equal(untouched.statement, original);
		assert.equal(untouched.caseMaterial, undefined);
	}
	assert.equal(prepare(combined, passage).statement, combined, "an explicit field wins");
	assert.equal(prepare(combined, "@previous").statement, combined);
	const normalized = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "first", arguments: prepare(combined) });
	lane.begin([], () => true);
	const first = await tool.execute("first", normalized);
	assert.ok(!first.isError);
	const raw = call(1, "problem", { statement: combined });
	const committed = practiceToolResults([{ ...raw, text: "ok", details: first.details }]);
	const step = stepMessages(raw.owner, committed, []);
	const history = [step.message, ...step.results];
	assert.equal(previousMaterial(history), material);
	const followup = questionStep(batch(2, "recall", written), history);
	assert.equal(caseMaterialOf(followup.calls[0]?.input), material);
	lane.end();
	lane.begin([], () => true, { instructions: "", statement: combined });
	const original = await tool.execute("retest", normalized);
	assert.equal(original.details.practiceArgs.statement, combined);
	assert.equal(caseMaterialOf(original.details.practiceArgs), undefined);
	lane.end();
});

test("practice archives each independent part, waits for conclude, and cannot override a retest original", async () => {
	const history: LhMessage[] = [];
	const lane = createPracticeLane(() => []);
	const input = { statement: "找出代码中的问题。", mode: "composition", modelSolution: "PRIVATE SOLUTION", caseMaterial: passage };
	const problem = lane.tools.find(t => t.name === "problem")!;
	const conclude = lane.tools.find(t => t.name === "conclude")!;
	const pose = async (seq: number, tool: typeof problem, args: unknown) => {
		const command = call(seq, tool.name, args);
		const result = await tool.execute(command.callId, args);
		assert.ok(!result.isError, JSON.stringify(result.content));
		const tools = practiceToolResults([{ ...command, text: "ok", details: result.details }]);
		const step = stepMessages(command.owner, tools, history);
		history.push(step.message, ...step.results);
	};
	lane.begin(history, () => true);
	const more = { ...input, statement: "给出能覆盖该问题的反例。", caseMaterial: "@previous" };
	assert.ok((await problem.execute("no-previous", more)).isError);
	await pose(1, problem, input);
	lane.end();
	lane.begin(history, () => true);
	assert.ok((await problem.execute("premature", more)).isError);
	const grade = { outcome: "solved", verdict: "正确", rung: null, missClass: null, retest: false };
	assert.ok((await conclude.execute("unanswered", grade)).isError);
	lane.end();
	const first = activeProblemOf(history);
	assert.ok(first);
	history.push({ ...newThinkingMessage(first.toolCallId, "编号 2 重复出现，统计前应先去重。"), dshInput: true });
	lane.begin(history, () => true);
	await pose(2, conclude, grade);
	lane.end();
	lane.begin(history, () => true);
	await pose(3, problem, more);
	assert.equal(caseMaterialOf(activeProblemOf(structuredClone(history))?.input), passage);
	const posed = projectSessionEvidence({ messages: history } as ChatRecord)?.events.filter(e => e.kind === "problem");
	assert.deepEqual(posed?.map(p => [p.context, p.text]), [[passage, input.statement], [passage, more.statement]]);
	lane.end();
	lane.begin([], () => true, { instructions: "", statement: "原题文本" });
	const retest = await problem.execute("exact", input);
	assert.ok(!retest.isError);
	assert.equal(retest.details.practiceArgs.statement, "原题文本");
	assert.equal(caseMaterialOf(retest.details.practiceArgs), undefined);
	lane.end();
});

test("reading and collapsing shared material preserves the draft and leaves the native choices and submit key alone", async t => {
	const saved = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => { if (saved === undefined) delete process.env.LH_RELEASE_PREFIX; else process.env.LH_RELEASE_PREFIX = saved; });
	const { PracticeDock } = await import("../components/practice-dock.tsx");
	const { QuestionDock } = await import("../components/question-dock.tsx");
	const { CaseMaterial } = await import("../components/case-material.tsx");
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const fixture = await mountPluginChrome({ activate() {} }, null);
	t.after(fixture.close);
	const { document } = fixture;
	const sent: string[] = [];
	const input = { statement: "判断结果。\nA. 两项\nB. 三项", caseMaterial: "A. 分组甲\nB. 分组乙", modelSolution: "PRIVATE SOLUTION" };
	await fixture.render(<LanguageProvider initial="zh">
		<PracticeDock problemCallId="p" input={input} expanded onExpand={() => {}} onSubmit={value => sent.push(value)} />
	</LanguageProvider>);
	assert.deepEqual([...document.querySelectorAll("[role=radio]")].map(el => el.textContent), ["A. 两项", "B. 三项"]);
	assert.doesNotMatch(document.body.textContent!, /PRIVATE SOLUTION/);
	const toggle = () => document.querySelector<HTMLButtonElement>("[data-case-material] button")!;
	assert.equal(toggle().getAttribute("aria-expanded"), "true");
	assert.ok(document.body.textContent!.indexOf("分组甲") < document.body.textContent!.indexOf("判断结果"));
	await act(async () => { document.querySelector<HTMLButtonElement>("[data-practice-option=A]")!.click(); });
	const key = new window.Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperty(key, "key", { value: "Enter" });
	await act(async () => { toggle().focus(); toggle().dispatchEvent(key); toggle().click(); });
	assert.deepEqual(sent, []);
	assert.equal(toggle().getAttribute("aria-expanded"), "false");
	assert.equal(document.querySelector('[role="textbox"]')?.textContent, "A");
	await fixture.render(<LanguageProvider key="en" initial="en">
		<QuestionDock toolName="recall" toolCallId="r" input={{ ...written, caseMaterial: "Another passage", type: "check", nodeId: "n" }}
			expanded onExpand={() => {}} onSubmit={() => assert.fail("must wait for user input")} />
	</LanguageProvider>);
	assert.equal(toggle().textContent, "Shared material");
	assert.equal(document.body.textContent!.split("Another passage").length, 2);
	assert.match(document.body.textContent!, /保留首次出现/);
	assert.doesNotMatch(document.body.textContent!, /PRIVATE SOLUTION/);
	await fixture.render(<CaseMaterial input={input} history />);
	assert.equal(toggle().getAttribute("aria-expanded"), "false");
	await act(async () => { toggle().click(); });
	assert.match(document.body.textContent!, /分组甲/);
	await fixture.render(<CaseMaterial input={written} />);
	assert.equal(document.querySelector("[data-case-material]"), null, "unresolved references never reach the learner");
});
