import assert from "node:assert/strict";
import test from "node:test";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import { desktopProjection } from "../../src/server/dsh-sync-projection.ts";
import { cuedCheck } from "../helpers/session-query-fixtures.ts";

const directory = "DSHLearn/数学";
const plan = { nodes: [{ id: "compose-rates", title: "复合变化率" }], edges: [], version: 1 };

test("A desktop answer advances progress alone. A later remark, side chat or session update advances neither field", () => {
	const record = structuredClone(cuedCheck);
	record.tree = plan;
	const pose = record.messages.find(m => m.id === "msg_teach_pose")!;
	const answer = record.messages.find(m => m.id === "msg_teach_answer")!;
	const original = desktopProjection(record, directory)!;
	assert.equal(original.planTime, pose.timestamp);
	assert.equal(original.progressTime, answer.timestamp);
	assert.match(original.progress!, /已作答 1 题/u);
	const later = answer.timestamp + 86_400_000;
	record.updatedAt = new Date(later).toISOString();
	record.messages.push({ id: "comment", timestamp: later, role: "user", content: "请慢一点" });
	const next = desktopProjection(record, directory, {}, [{
		id: "pace", time: later + 1, status: "completed", request: "再慢一点", owner: "fixture", parts: [],
	}])!;
	assert.ok(next.updated > original.updated);
	assert.equal(next.planTime, original.planTime);
	assert.equal(next.progressTime, original.progressTime);
});

test("Successful plan edits date the tree independently of progress. Failed edits are ignored", () => {
	const record: ChatRecord = structuredClone(cuedCheck);
	record.tree = plan;
	const at = Date.parse(record.updatedAt) + 120_000;
	const prior = desktopProjection(record, directory)!;
	for (const ok of [true, false]) {
		record.messages.push({
			role: "toolResult", id: "plan-" + ok, timestamp: at + (ok ? 0 : 1000), toolName: "plan_init",
			toolCallId: "make-plan-" + ok, isError: !ok, details: { ok, tree: plan }, content: [],
		});
	}
	const changed = desktopProjection(record, directory)!;
	assert.equal(changed.planTime, at);
	assert.equal(changed.progressTime, prior.progressTime);
	assert.equal(changed.progress, prior.progress);
	assert.doesNotMatch(JSON.stringify(changed), /make-plan|plan_init/u);
});
