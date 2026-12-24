/** Strict conclude gate (Q97 premature-end incident): a problem may close
 *  only after a learner submission that actually answers. No submission,
 *  question-dominant submissions, and submissions still carrying
 *  definitional questions are refused; explicit end intent always passes.
 *  The same-reply guard refuses a conclude issued in the reply that just
 *  put a question to the learner. */
import assert from "node:assert/strict";
import test from "node:test";
import { concludeRefusal, textEndsWithOpenPrompt } from "../src/core/practice-problems.ts";
import { concludeTool, makePracticeConcludeGuard, type PracticeGate } from "../src/agent/tools/practice.ts";

const ANSWER = "未测模型不能用，因为它无法保证按工作流执行，工具参数填写不可控，出款节点必须锁定已评测模型并做确定性校验，宁可暂停也不能降级。";
const Q97_SUBMISSION = ANSWER + " 什么是重排？什么情况能叫降级？";

test("concludeRefusal: no submission refuses, explicit end passes", () => {
	assert.match(concludeRefusal(undefined, "solved")!, /no learner submission/);
	assert.match(concludeRefusal("", "solved")!, /no learner submission/);
	assert.equal(concludeRefusal("就到这里，结束吧。", "movedOn"), undefined);
	assert.equal(concludeRefusal("下一题。", "movedOn"), undefined);
	assert.equal(concludeRefusal(undefined, "dismissed"), undefined);
});

test("concludeRefusal: definitional questions refuse even with an answer present (Q97)", () => {
	assert.match(concludeRefusal(Q97_SUBMISSION, "solvedWithHints")!, /definitional/);
	assert.match(concludeRefusal("为什么出款不能降级？", "solved")!, /definitional/);
});

test("concludeRefusal: question-dominant refuses, a committed answer passes", () => {
	assert.match(concludeRefusal("重排是什么意思？降级呢？子代理又是什么？", "solved")!, /mostly questions|definitional/);
	assert.equal(concludeRefusal(ANSWER, "solved"), undefined);
	assert.equal(concludeRefusal("C", "solved"), undefined);
	assert.equal(concludeRefusal("我选 C，因为刷新只能读已落库消息，不能重放写操作。", "solved"), undefined);
});

test("textEndsWithOpenPrompt catches trailing asks, not verdicts", () => {
	assert.equal(textEndsWithOpenPrompt("现在你可以用一句话把答案总结出来了：为什么前面三个可以降级，出款节点不能换未测模型？"), true);
	assert.equal(textEndsWithOpenPrompt("请你用一句话总结一下降级的边界。"), true);
	assert.equal(textEndsWithOpenPrompt("C 正确。刷新时只读状态，不重放写操作。"), false);
	assert.equal(textEndsWithOpenPrompt(""), false);
});

test("concludeTool enforces the gate and keeps the slot open on refusal", async () => {
	const gate: PracticeGate = { problemActive: true };
	let submission: string | undefined = Q97_SUBMISSION;
	const tool = concludeTool(gate, () => submission);
	const args = { outcome: "solvedWithHints", verdict: "v", rung: "R1", missClass: "cue", retest: true } as never;
	const refused = await tool.execute("c1", args);
	assert.equal(refused.isError, true);
	assert.equal(gate.problemActive, true, "a refused conclude must not close the problem");
	submission = ANSWER;
	const ok = await tool.execute("c2", args);
	assert.equal(ok.isError, undefined);
	assert.equal(gate.problemActive, false);
});

test("same-reply guard blocks conclude after an open prompt, caps at 2", async () => {
	const guard = makePracticeConcludeGuard();
	const message = {
		content: [
			{ type: "text", text: "你可以用一句话总结一下吗？" },
			{ type: "toolCall", id: "call-1", name: "conclude", arguments: {} },
		],
	} as never;
	const ctx = { assistantMessage: message, toolCall: (message as { content: Array<{ id: string }> }).content[1] } as never;
	const blocked = await guard.beforeToolCall!(ctx, undefined as never);
	assert.equal(blocked?.block, true);
	const verdictOnly = await guard.beforeToolCall!({
		assistantMessage: { content: [{ type: "text", text: "答对了。" }, { type: "toolCall", id: "call-2", name: "conclude", arguments: {} }] },
		toolCall: { id: "call-2", name: "conclude" },
	} as never, undefined as never);
	assert.equal(verdictOnly, undefined);
	const otherTool = await guard.beforeToolCall!({
		assistantMessage: message,
		toolCall: { id: "call-1", name: "read" },
	} as never, undefined as never);
	assert.equal(otherTool, undefined);
});
