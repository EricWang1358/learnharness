import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestDetail, RetestPage } from "../../src/core/dsh-workspace.ts";
import { activeProblemOccurrenceOf } from "../../src/core/native-messages.ts";
import { createPracticeLane, validatePracticeInput } from "../../src/server/dsh-practice.ts";
import { originalProblem, prepareRetestBatch, recordRetestOutcome, retestTurn } from "../../src/server/dsh-retest-practice.ts";
import { readRetests } from "../../src/server/dsh-retest-store.ts";
import { retestRequest } from "../../src/server/dsh-retest.ts";
import { CourseDirectory, CourseError } from "../../src/server/dsh-workspaces.ts";
import { assistedPractice } from "../helpers/session-query-fixtures.ts";

function setup(t: TestContext) {
	const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "lh-review-queue-")));
	t.after(() => {
		assert.equal(resolve(root, ".."), fs.realpathSync.native(tmpdir()));
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const directory = new CourseDirectory(join(root, "data"));
	const space = directory.register(root).id;
	const first = structuredClone(assistedPractice);
	const second = { ...structuredClone(first), id: "second" };
	Object.assign(args(second, 0), { statement: "Another problem\nA. Yes\nB. No" });
	const records = new Map([first, second].map(record => [record.id, record]));
	const chats = { listChats: () => [...records.values()], getChat: (id: string) => records.get(id) ?? null };
	for (const id of records.keys()) directory.birth(id, "read-only");
	const refs = (retestRequest(directory, chats, { action: "retest-list", space }) as RetestPage).selectable;
	const items = [first, second].map(source => refs.find(ref => ref.course === source.id)!);
	const record = { ...structuredClone(first), id: "practice" };
	directory.birth(record.id, "read-only", undefined, { retestBatch: { order: "list", items } });
	const progress = () => readRetests(directory, first.id)[items[0]!.id];
	return { directory, chats, space, items, record, first, second, records, progress };
}

function args(record: ChatRecord, index: number) {
	const owner = record.messages[index];
	assert.ok(owner?.role === "assistant" && owner.content[0]?.type === "toolCall");
	return owner.content[0].arguments;
}

test("new reviews resolve references at creation and re-check them after asynchronous sorting", async t => {
	const { directory, chats, space, items, records, first } = setup(t);
	const signal = new AbortController().signal;
	for (const order of ["bad", null, undefined]) {
		await assert.rejects(prepareRetestBatch(directory, chats, { order, items }, space, signal), CourseError);
	}
	const list = await prepareRetestBatch(directory, chats, { order: "list", items: items.map(item => ({ ...item, question: "fake", answer: "fake" })) },
		space, signal, async () => assert.fail("list order must be local"));
	assert.deepEqual(list, { order: "list", items });
	await assert.rejects(prepareRetestBatch(directory, chats, { order: "ai", items }, space, signal, async details => {
		records.delete(first.id);
		return details.reverse();
	}), (e: unknown) => e instanceof CourseError && e.status === 404);
});

test("the queue sends only one original, follows explicit next, and survives reopening without relying on model numbering", t => {
	const { directory, chats, record, second, records } = setup(t);
	const fresh = { ...record, messages: [] };
	const question = retestTurn(directory, chats, fresh, { type: "text", text: "go" })!;
	assert.match(question.statement!, /compute the rate of change/);
	assert.doesNotMatch(question.instructions, /Another problem|The outer rate|What do I do|Combined the two/);
	const opened = { ...record, messages: record.messages.slice(0, 2) };
	assert.equal(retestTurn(directory, chats, opened, { type: "thinking", text: "30", problemCallId: "call_practice_rates" })!.statement, undefined);
	assert.equal(retestTurn(directory, chats, record, { type: "text", text: "next? explain this" })!.statement, undefined);
	const next = retestTurn(new CourseDirectory(resolve(directory.folder, "..")), chats, record, { type: "next" })!;
	assert.equal(next.statement, "Another problem\nA. Yes\nB. No");
	const failed = structuredClone(opened);
	Object.assign(failed.messages[1]!, { isError: true });
	assert.equal(retestTurn(directory, chats, failed, { type: "next" })!.statement, question.statement);
	records.delete(second.id);
	assert.throws(() => retestTurn(directory, chats, record, { type: "next" }), CourseError);
	assert.equal(retestTurn(directory, chats, record, { type: "text", text: "explain" })!.statement, undefined);
});

test("a quiz keeps its passage and displayed choice order without disclosing learner history or the solution", () => {
	const detail = { context: "Passage", question: "Question", options: ["A. One", "Two"],
		previous: "previous", correct: [1], solution: "secret" } as RetestDetail;
	assert.equal(originalProblem(detail), "Passage\n\nQuestion\n\nA. One\nB. Two");
});

test("a completed review refuses stale Next requests while leaving follow-up explanation open", t => {
	const { directory, chats, items, record } = setup(t);
	directory.edit(index => { index.courses[record.id]!.retestBatch = { order: "list", items: items.slice(0, 1) }; });
	assert.throws(() => retestTurn(directory, chats, record, { type: "next" }), (e: unknown) => e instanceof CourseError && e.status === 409);
	const followup = retestTurn(directory, chats, record, { type: "text", text: "Why?" });
	assert.ok(followup && !followup.statement);
});

test("a model cannot replace the original, pose twice, or advance on a follow-up", async () => {
	const lane = createPracticeLane(() => []);
	const tool = lane.tools.find(tool => tool.name === "problem")!;
	const input = { statement: "wrong statement", target: ["wrong-id"], mode: "recall", modelSolution: "30" };
	lane.begin([], () => true, { statement: "original", instructions: "" });
	const result = await tool.execute("call", input);
	assert.ok(!result.isError);
	assert.equal(result.details.practiceArgs.statement, "original");
	assert.equal(result.details.practiceArgs.target, undefined);
	assert.ok((await tool.execute("again", input)).isError);
	lane.end();
	lane.begin([], () => true, { instructions: "follow-up" });
	assert.ok((await tool.execute("followup", input)).isError);
	lane.end();
	lane.begin([], () => true);
	assert.ok((await tool.execute("normal", input)).isError, "ordinary practice still validates explicit graph targets");
});

test("a persisted independent result passes the correct original once and never overwrites the source lesson", t => {
	const { directory, chats, record, first, progress } = setup(t);
	const original = JSON.stringify(first);
	Object.assign(args(record, 5), { outcome: "solved", rung: null, retest: false });
	recordRetestOutcome(directory, chats, record, record.messages.length);
	assert.equal(progress(), undefined, "a follow-up is not a new grade");
	recordRetestOutcome(directory, chats, record, 5);
	const saved = progress();
	assert.equal(saved?.outcome, "independent");
	assert.match(saved!.answer!, /the composite rate is 30/);
	Object.assign(args(record, 5), { outcome: "surrendered" });
	recordRetestOutcome(directory, chats, record, 5);
	assert.deepEqual(progress(), saved);
	assert.equal(JSON.stringify(first), original);
});

test("a request to resume grading never grants permission to skip or surrender the current problem", async t => {
	const { record } = setup(t);
	record.messages.splice(5);
	Object.assign(record.messages[0]!, { api: "dsh" });
	Object.assign(record.messages[4]!, { dshInput: true });
	const occurrence = activeProblemOccurrenceOf(record.messages)!;
	const [request] = validatePracticeInput(record, { type: "resume-grading", occurrence, afterId: record.messages[4]!.id });
	const lane = createPracticeLane(() => [], () => false);
	const finish = lane.tools.find(tool => tool.name === "conclude")!;
	assert.match(finish.parameters.properties.outcome.description, /movedOn only for an explicit skip/);
	assert.match(finish.parameters.properties.endsSet.description, /correct final answer is still solved/);
	lane.begin([...record.messages, request!], () => true, { instructions: "review" });
	for (const outcome of ["movedOn", "surrendered"]) {
		assert.ok((await finish.execute(outcome, { outcome })).isError);
	}
	const success = await finish.execute("verified", { outcome: "solvedWithHints", endsSet: true });
	assert.ok(!success.isError);
	assert.equal(success.details.practiceArgs.endsSet, undefined, "only the real review count can close a batch");
	lane.end();
});

test("resuming grading keeps the original position, answer and hint history", t => {
	const { directory, chats, record, progress } = setup(t);
	const conclusion = record.messages.splice(5);
	Object.assign(record.messages[0]!, { api: "dsh" });
	Object.assign(record.messages[4]!, { dshInput: true });
	const occurrence = activeProblemOccurrenceOf(record.messages)!;
	const request = { type: "resume-grading", occurrence, afterId: record.messages[4]!.id } as const;
	const review = retestTurn(directory, chats, record, request)!;
	assert.equal(review.statement, undefined);
	assert.match(review.instructions, /review 1\/2/);
	const [marker] = validatePracticeInput(record, request);
	record.messages.push({ ...marker!, dshInput: true });
	recordRetestOutcome(directory, chats, record, 5);
	assert.equal(progress(), undefined);
	record.messages.push(...conclusion);
	recordRetestOutcome(directory, chats, record, 6);
	assert.equal(progress()?.outcome, "assisted");
	assert.match(progress()!.answer!, /the composite rate is 30/);
	assert.match(retestTurn(directory, chats, record, { type: "next" })!.statement!, /Another problem/);
});

test("a hint, scheduled retest, empty work, mismatched original, or failed conclusion cannot produce a pass", t => {
	const { directory, chats, record, progress } = setup(t);
	for (const mutation of ["no work", "wrong statement", "failed tool", "attention", "hint", "retest", "assisted"]) {
		const attempt = structuredClone(record);
		Object.assign(args(attempt, 5), { outcome: mutation === "assisted" ? "solvedWithHints" : "solved",
			rung: mutation === "hint" ? "R2" : mutation === "attention" ? "R0" : null, retest: mutation === "retest" });
		if (mutation === "no work") attempt.messages.splice(2, 3);
		if (mutation === "wrong statement") Object.assign(args(attempt, 0), { statement: "not the original" });
		if (mutation === "failed tool") Object.assign(attempt.messages[6]!, { isError: true });
		recordRetestOutcome(directory, chats, attempt, 2);
		assert.equal(progress()?.outcome, ["attention", "hint", "retest", "assisted"].includes(mutation) ? "assisted" : undefined, mutation);
	}
});
