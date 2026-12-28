import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { TextRequest, TextResult } from "../../src/core/contracts/dsh-classroom.ts";
import type { RetestDetail, RetestPage } from "../../src/core/dsh-workspace.ts";
import { retestKey, selectedRetests } from "../../src/core/retest-ref.ts";
import { orderRetest, suggestRetest } from "../../src/server/dsh-retest-order.ts";
import { CourseDirectory, CourseError } from "../../src/server/dsh-workspaces.ts";
import { assistedPractice } from "../helpers/session-query-fixtures.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const selection = { provider: "fixture", model: "tutor", reasoningEffort: "high" };
function teacher(generate: (input: TextRequest, signal: AbortSignal) => Promise<TextResult>) {
	return async () => ({ selection, generate });
}
const active = new AbortController().signal;
const status = (code: number) => (e: unknown) => e instanceof CourseError && e.status === code && !e.message.includes("private");
function item(i: number, preview = "同一段题干"): RetestDetail {
	return {
		id: "private-item-" + i, course: "private-course", messageId: "private-message", title: "private-title",
		time: null, kind: "practice", reason: "incorrect", status: "pending", preview, question: "private-question",
		previous: "private-answer", solution: "private-solution", thinking: "private-thinking", context: "private-context",
		options: ["private-choice"], correct: [0], verdict: "private-verdict",
	};
}
const two = [item(1), item(2)];

test("a suggestion picks one exact course copy and keeps the local revision out of the teacher request", async () => {
	const version = "e".repeat(64);
	const copies = ["a", "b"].map(course => ({ ...item(1), course, questionVersion: version }));
	const plan = await suggestRetest(copies, "one", active, "en", teacher(async input => {
		assert.ok(!JSON.stringify(input.turns).includes(version));
		return { outcome: "done", text: JSON.stringify({ scope: "One match.", ids: [2] }) };
	}));
	assert.deepEqual(plan.items, [{ id: copies[1]!.id, course: "b", questionVersion: version }]);
	const keys = new Set(plan.items.map(retestKey));
	assert.deepEqual(selectedRetests(copies, keys), [copies[1]]);
	assert.deepEqual(selectedRetests([{ ...copies[1]!, questionVersion: "changed" }], keys), []);
});

test("ordering preserves all 42 originals with one tool-free call using only numbered previews", async () => {
	const items = Array.from({ length: 42 }, (_, i) => item(i));
	items[0] = item(0, "简答 " + "字".repeat(140) + "private-tail");
	items[1] = item(1, "参见 D:\\private\\notes.md");
	items[2] = item(2, "题目 /home/private/notes.md");
	items[3] = item(3, "题目 file:///C:/private/notes.md");
	items[4] = item(4, "题目 \\\\private\\share");
	items[5] = item(5, "题目 `/资料/private.md`");
	items[6] = item(6, "题目/Users/private/notes.md");
	items[7] = item(7, "题目 '/资料/private.md'");
	const reversed = items.map((_, i) => items.length - i);
	let calls = 0;
	const ordered = await orderRetest(items, active, teacher(async input => {
		calls++;
		assert.equal(input.model, selection);
		assert.match(input.sessionId, /^retest-order-/);
		assert.doesNotMatch(JSON.stringify(input), /private/);
		assert.equal(input.turns.length, 1);
		assert.equal(input.turns[0]!.role, "user");
		const payload = JSON.parse(input.turns[0]!.text);
		assert.equal(payload.length, 42);
		assert.equal(payload[0].preview.length, 120);
		assert.deepEqual(payload[1], { id: 2, kind: "practice", preview: "参见 …" });
		assert.deepEqual(payload[41], { id: 42, kind: "practice", preview: "同一段题干" });
		return { text: JSON.stringify(reversed), outcome: "done" };
	}));
	assert.equal(calls, 1);
	for (const [i, original] of items.entries()) {
		assert.equal(original.id, "private-item-" + i);
		assert.equal(ordered[41 - i], original);
	}
});

test("a single selected item never opens the model route; JSON fences are tolerated", async () => {
	const one = [item(1)];
	assert.equal(await orderRetest(one, active, async () => assert.fail("must not resolve a teacher")), one);
	assert.deepEqual(await orderRetest(two, active, teacher(async () => ({
		outcome: "done", text: "```json\n[2,1]\n```",
	}))), [two[1], two[0]]);
});

test("reject incomplete, duplicated, foreign or non-integer indices without retries or raw model output", async () => {
	const bad = ["private", "null", "[]", "[1]", "[1,1]", "[2,3]", "[1,0]", "[1,1.5]", '[1,"2"]', "[1,2,3]", "[1,2] private"];
	let calls = 0;
	for (const text of bad) {
		await assert.rejects(orderRetest(two, active, teacher(async () => {
			calls++;
			return { outcome: "done", text };
		})), status(502));
	}
	assert.equal(calls, bad.length);
});

test("failed lookup and interrupted model results are safe failures, even with valid-looking text", async () => {
	await assert.rejects(orderRetest(two, active, async () => { throw new Error("private"); }), status(503));
	await assert.rejects(orderRetest(two, active, teacher(async () => { throw new Error("private"); })), status(502));
	for (const outcome of ["aborted", "error"] as const) {
		await assert.rejects(orderRetest(two, active, teacher(async () => ({ outcome, text: "[1,2]" }))), status(502));
	}
});

test("cancellation stops lookup or generation without waiting for the worker", { timeout: 2_000 }, async () => {
	let lookups = 0;
	await assert.rejects(orderRetest(two, AbortSignal.abort(), async () => { lookups++; throw new Error("private"); }), status(409));
	assert.equal(lookups, 0);
	const slow = new AbortController();
	const pending = orderRetest(two, slow.signal, () => new Promise(() => {}));
	slow.abort();
	await assert.rejects(pending, status(409));
	const inFlight = new AbortController();
	let stopped = false;
	await assert.rejects(orderRetest(two, inFlight.signal, teacher(async (_, signal) => {
		inFlight.abort();
		stopped = signal.aborted;
		return new Promise(() => {});
	})), status(409));
	assert.equal(stopped, true);
});

test("AI ordering times out without waiting for a stuck model", { timeout: 2_000 }, async t => {
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", () => deadline.signal);
	await assert.rejects(orderRetest(two, active, teacher(async () => {
		deadline.abort();
		return new Promise(() => {});
	})), status(504));
});

test("natural language picks cover every page, send only local dates and previews, and keep list order", async t => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 20, 0, 2) });
	const items = Array.from({ length: 42 }, (_, i) => item(i));
	items[0] = { ...item(0, "中等题 D:\\private\\book.md"), time: new Date(2026, 11, 19, 23, 59).getTime() };
	const candidates = items.map((it, i) => i === 0 ? { ...it, format: "简答题" } : it);
	const scope = "只有两道符合条件的简答题。";
	let calls = 0;
	const proposal = await suggestRetest(candidates, "  选三道中等简答题 /Users/private/notes.txt  ", active, "zh", teacher(async input => {
		calls++;
		assert.equal(input.model, selection);
		assert.match(input.instructions, /Simplified Chinese/);
		assert.doesNotMatch(JSON.stringify(input), /private/);
		assert.equal(input.turns.length, 1);
		const payload = JSON.parse(input.turns[0]!.text);
		assert.deepEqual(Object.keys(payload).sort(), ["candidates", "goal", "today"]);
		assert.equal(payload.goal, "选三道中等简答题…");
		assert.equal(payload.today, "2026-12-20");
		assert.equal(payload.candidates.length, 42);
		assert.deepEqual(payload.candidates[0], { id: 1, kind: "practice", preview: "中等题 …", format: "简答题", date: "2026-12-19" });
		assert.deepEqual(payload.candidates[41], { id: 42, kind: "practice", preview: "同一段题干", date: null });
		return { text: JSON.stringify({ scope, ids: [42, 1] }), outcome: "done" };
	}));
	assert.equal(calls, 1);
	assert.deepEqual(proposal, { scope, items: [0, 41].map(i => ({ course: items[i]!.course, id: items[i]!.id })) });
});

test("single candidates still need a semantic match; an empty selection is a valid proposal", async () => {
	const none = { scope: "No matching programming questions.", ids: [] };
	const proposal = await suggestRetest([item(1)], "Programming", active, "en", teacher(async input => {
		assert.match(input.instructions, /in English/);
		return { text: JSON.stringify(none), outcome: "done" };
	}));
	assert.deepEqual(proposal, { scope: none.scope, items: [] });
});

test("invalid goals, empty ranges and oversized requests never start generation or truncate candidates", async () => {
	let lookups = 0;
	const unused = async () => { lookups++; throw new Error("private"); };
	assert.deepEqual(await suggestRetest([], "概念题", active, "zh", unused), { scope: "当前范围内没有可选的题目。", items: [] });
	for (const invalid of ["", "  ", "x".repeat(501)]) {
		await assert.rejects(suggestRetest(two, invalid, active, "zh", unused), status(400));
	}
	const many = Array.from({ length: 800 }, (_, i) => item(i, "题".repeat(120)));
	await assert.rejects(suggestRetest(many, "all", active, "en", unused), status(413));
	assert.equal(lookups, 0);
	let calls = 0;
	await assert.rejects(suggestRetest(many.slice(0, 42), "all", active, "en", async () => ({
		selection, contextWindow: 4096, generate: async () => { calls++; throw new Error("private"); },
	})), status(413));
	assert.equal(calls, 0);
});

test("invalid IDs, extra content and unsafe scope text are never returned by the suggestion endpoint", async () => {
	const invalid = [null, [], { scope: "private" }, { ids: [] }, { scope: "private", ids: [1], question: "new" },
		...[[0], [1, 1], [-1], [1.5], [1, "2"], [3], [1, 2, 3], "1", null].map(ids => ({ ids, scope: "private" })),
		...["", "  ", 9, {}, "a".repeat(201), "line\nbreak", "**markdown**", "```json", "\u202e", "# Title", "正确答案是 B",
			"Answer: B", "<img src=x>", "[link](https://example.org)", "file:///private/a.pdf"].map(scope => ({ ids: [1], scope }))];
	for (const response of invalid) {
		await assert.rejects(suggestRetest(two, "test", active, "zh", teacher(async () => ({
			outcome: "done", text: JSON.stringify(response),
		}))), status(502));
	}
});

test("suggestions cancel or time out safely without exposing model errors", { timeout: 2_000 }, async t => {
	await assert.rejects(suggestRetest(two, "test", active, "zh", teacher(() => { throw new CourseError("private"); })), status(502));
	await assert.rejects(suggestRetest(two, "test", AbortSignal.abort(), "zh", async () => { throw new Error("private"); }), status(409));
	const controller = new AbortController();
	await assert.rejects(suggestRetest(two, "test", controller.signal, "zh", teacher(async () => {
		controller.abort();
		return { outcome: "done", text: '{"ids":[1],"scope":"Cancelled"}' };
	})), status(409));
	const timer = new AbortController();
	t.mock.method(AbortSignal, "timeout", () => timer.signal);
	await assert.rejects(suggestRetest(two, "test", active, "en", teacher(async () => {
		timer.abort();
		return new Promise(() => {});
	})), status(504));
});

test("packaged desktop rejects bad AI order without an empty lesson, then persists a valid retry", {
	timeout: 90_000,
	skip: (!process.env.LH_DSH_SMOKE_SERVER || process.env.LH_DSH_BROWSER_TEST !== "1") && "Requires the staged desktop server",
}, async t => {
	const fixture = await tutorFixture(t, attempt => attempt === 1 ? "[1,1]" : "[2,1]");
	const { api, send, data, workspace } = await desktopFixture(t, fixture);
	const provider = "local-order";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "Test",
		api: "openai-completions", models: ["tutor", "other"], baseURL: fixture.endpoint, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } }, cheap: { model: { provider, id: "other" } } }, "PUT");
	const draft = { kind: "practice", workspace: { mode: "learn", space: null } };
	for (let i = 0; i < 2; i++) {
		const { id } = await (await api("/api/chats", { ...draft, title: "private-source-" + i })).json();
		const path = resolve(data, "chats", id + ".json");
		const original = JSON.parse(await readFile(path, "utf8"));
		await writeFile(path, JSON.stringify({ ...original, messages: assistedPractice.messages }));
	}
	const { selectable } = await workspace<RetestPage>({ action: "retest-list" });
	assert.equal(selectable.length, 2);
	const request = { ...draft, title: "复测练习", retestBatch: { order: "ai", items: selectable } };
	const directory = new CourseDirectory(data);
	const before = directory.read().courses;
	const invalid = await send("/api/chats", request);
	assert.equal(invalid.status, 502);
	assert.deepEqual(await invalid.json(), { error: "AI 返回的题序不完整或有重复，请重试或改用列表顺序。" });
	assert.equal((await (await api("/api/chats")).json()).chats.length, 2);
	assert.deepEqual(directory.read().courses, before);
	assert.equal(fixture.requests.length, 1);

	const { id } = await (await api("/api/chats", request)).json();
	assert.equal(fixture.requests.length, 2);
	for (const call of fixture.requests) {
		assert.equal(call.model, "tutor");
		assert.ok(!call.tools?.length);
		const sent = JSON.stringify(call.messages);
		assert.match(sent, /compute the rate of change/);
		assert.doesNotMatch(sent, /private-source|The inner rate|The outer rate|Combined the two/);
		for (const ref of selectable) assert.ok(!sent.includes(ref.course) && !sent.includes(ref.id));
	}
	assert.deepEqual(directory.read().courses[id]?.retestBatch, { order: "ai", items: [...selectable].reverse() });
	assert.equal((await workspace()).courses[id]?.retestTotal, 2);
	assert.equal((await (await api("/api/chats")).json()).chats.length, 3);
});
