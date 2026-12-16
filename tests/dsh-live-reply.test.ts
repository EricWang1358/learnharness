import assert from "node:assert/strict";
import test from "node:test";
import { DshLiveReply } from "../src/server/dsh-live-reply.ts";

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
