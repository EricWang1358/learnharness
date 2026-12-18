import assert from "node:assert/strict";
import test from "node:test";
import { missingCheckPassage, reasoningGroups } from "../components/dsh-lesson-display.ts";
import { projectView } from "../src/core/view.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { DshLiveReply } from "../src/server/dsh-live-reply.ts";

test("tool activity survives validation, never leaks arguments, and stops on a retry or the next text", () => {
	const live = new DshLiveReply();
	const attempt = "question";
	live.apply({ type: "start", attempt });
	live.apply({ type: "text", attempt, index: 0, text: "intro" });
	const content = live.apply({ type: "activity", attempt, activity: "question" });
	assert.deepEqual(content, [{ type: "text", text: "intro" }]);
	assert.equal(live.apply({ type: "activity", attempt, activity: "question" }), undefined);
	live.apply({ type: "end", attempt, committed: true });
	assert.equal(live.snapshot().activity, "question");
	live.apply({ type: "start", attempt: "next" });
	assert.equal(live.snapshot().activity, "working");
	assert.equal(live.apply({ type: "activity", attempt, activity: "question" }), undefined);
	live.apply({ type: "text", attempt: "next", text: "more" });
	assert.equal(live.snapshot().activity, undefined);
	live.apply({ type: "activity", attempt: "next", activity: "question" });
	live.apply({ type: "end", attempt: "next", committed: false });
	assert.deepEqual(live.snapshot(), { content, ends: [1], activity: undefined });
});

test("DSH live reasoning stays separate and preserves immutable full snapshots", () => {
	const live = new DshLiveReply();
	const attempt = "one";
	assert.deepEqual(live.apply({ type: "start", attempt }), []);
	assert.equal(live.apply({ type: "text", attempt, index: 1, text: "" }), undefined);
	const first = live.apply({ type: "reasoning", attempt, index: 0, text: "a" });
	live.apply({ type: "text", attempt, index: 1, text: "b" });
	assert.deepEqual(live.apply({ type: "reasoning", attempt, index: 0, text: "c" }),
		[{ type: "thinking", thinking: "ac" }, { type: "text", text: "b" }]);
	assert.deepEqual(first, [{ type: "thinking", thinking: "a" }]);
	assert.equal(live.apply({ type: "block", kind: "reasoning", attempt, index: 0, text: "ac" }), undefined);
	live.apply({ type: "block", kind: "text", attempt, index: 1, text: "bd" });
	live.apply({ type: "block", kind: "reasoning", attempt, index: 2, text: "e" });
	assert.deepEqual(live.apply({ type: "end", attempt, committed: true }),
		[{ type: "thinking", thinking: "ac" }, { type: "text", text: "bd" }, { type: "thinking", thinking: "e" }]);
});

test("a retry only rolls back its own uncommitted step and cannot replay late chunks", () => {
	const live = new DshLiveReply();
	live.apply({ type: "start", attempt: "1" });
	live.apply({ type: "reasoning", attempt: "1", index: 0, text: "first" });
	const beforeTool = live.apply({ type: "end", attempt: "1", committed: true });
	assert.deepEqual(live.apply({ type: "start", attempt: "2" }), beforeTool);
	live.apply({ type: "reasoning", attempt: "2", index: 0, text: "discard" });
	assert.deepEqual(live.apply({ type: "end", attempt: "2", committed: false }), beforeTool);
	live.apply({ type: "start", attempt: "3" });
	assert.equal(live.apply({ type: "reasoning", attempt: "2", index: 0, text: "late" }), undefined);
	assert.deepEqual(live.apply({ type: "text", attempt: "3", text: "done" }),
		[{ type: "thinking", thinking: "first" }, { type: "text", text: "done" }]);
});

test("DSH keeps a plan and earlier prose above reasoning after a clarification, even on replay", () => {
	const live = new DshLiveReply();
	live.apply({ type: "start", attempt: "plan" });
	live.apply({ type: "reasoning", attempt: "plan", index: 0, text: "plan" });
	live.apply({ type: "end", attempt: "plan", committed: true });
	const plan = { after: 1, data: { kind: "full", version: 1, at: "", current: null,
		nodes: [{ id: "a", title: "A", status: "upcoming" }], edges: [] } };
	live.apply({ type: "start", attempt: "ask" });
	live.apply({ type: "text", attempt: "ask", text: "Confirm?" });
	live.apply({ type: "end", attempt: "ask", committed: true });
	const view = () => {
		const { content, ends } = live.snapshot();
		const draft = { id: "draft", role: "assistant", api: "dsh", stopReason: "pending", content, dshLive: { ends, plan } };
		const replay = JSON.parse(JSON.stringify(draft)) as LhMessage;
		return projectView([replay])[0]!.parts.map(p => p.text ?? p.type);
	};
	const prefix = ["step-start", "plan", "data-plan-block", "Confirm?"];
	assert.deepEqual(view(), prefix);
	live.apply({ type: "start", attempt: "retry" });
	live.apply({ type: "reasoning", attempt: "retry", index: 0, text: "new" });
	assert.deepEqual(view(), [...prefix, "new"]);
	live.apply({ type: "end", attempt: "retry", committed: false });
	assert.deepEqual(view(), prefix);
	live.apply({ type: "start", attempt: "answer" });
	live.apply({ type: "text", attempt: "answer", index: 0, text: "answer" });
	live.apply({ type: "reasoning", attempt: "answer", index: 1, text: "late thought" });
	assert.deepEqual(view(), [...prefix, "late thought", "answer"]);
});

test("consecutive retry traces share one disclosure and are not counted as a reading passage", () => {
	const parts = [{ type: "reasoning", text: "first" }, { type: "step-start" }, { type: "reasoning", text: "second", id: "r" },
		{ type: "text", text: "lesson" }, { type: "reasoning", text: "last" }];
	const groups = reasoningGroups(parts, "r");
	assert.deepEqual(groups.get(0), { text: "first\n\nsecond", streaming: true });
	assert.equal(groups.get(2), null);
	assert.equal(groups.get(4)?.text, "last");
	const messages = JSON.parse(JSON.stringify([
		{ role: "assistant", content: [{ type: "text", text: "previous question" }] },
		{ role: "toolResult", toolName: "quiz" },
		{ role: "assistant", api: "dsh", id: "check", content: [{ type: "thinking", thinking: "not prose" }] },
	]));
	assert.equal(missingCheckPassage(messages, "check"), true);
	messages[2].content.push({ type: "text", text: "lesson" });
	assert.equal(missingCheckPassage(messages, "check"), false);
});
