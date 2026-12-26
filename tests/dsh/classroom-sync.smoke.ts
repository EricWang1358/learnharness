import assert from "node:assert/strict";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { lessonProjection } from "../../dsh-plugin/sync/plugin.mjs";
import { withBook } from "../../dsh-plugin/sync/store.mjs";
import type { History, Submission } from "../../dsh-plugin/sync/schema.mjs";
import type { MasteryEntry, RetestPage } from "../../src/core/dsh-workspace.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("packaged classroom imports a plugin lesson, resumes on request and publishes only its own new turns", { timeout: 120000 }, async t => {
	const fixture = await tutorFixture(t, n => "桌面回复" + n + "，继续求导。");
	const { api, workspace, select, restart, send, workspacePath } = await desktopFixture(t, fixture);
	const folder = join(fixture.home, "跨端课堂");
	await mkdir(folder);
	const root = await realpath(folder);
	const { id: space } = await select(root);
	const db = join(fixture.home, ".learnharness", "classroom-sync", "v1");
	const user = (seq: number, text: string) => ({ seq, time: 100 + seq, type: "user/message", data: { source: { kind: "user" }, content: text } });
	const teacher = (seq: number, text: string) => ({ seq, time: 100 + seq, type: "assistant/message", data: {
		message: { content: [{ type: "thinking", thinking: "private-trace" }, { type: "text", text }] },
	} });
	const snap = lessonProjection("plugin-fixture", [
		user(0, '/learnharness 续学\n课程名："微积分"\n课程目录："DSHLearn/微积分"\n本次主题："复合函数"'),
		teacher(1, "### 学习计划\n- [x] 复合\n- [ ] 求导\n### 学习进度\n已完成复合\n### 随堂题 · 单选\n先求哪一层？\nA. 外层\nB. 内层"),
		user(2, "【作答 #1】\n选择：B. 内层\n把握度：90%\n思路：对内层求导"),
		teacher(3, "### 批改 · 需复习\n先看外层的导数。"),
	]) as Submission;
	const id = withBook(root, book => book.publish(snap), db);
	const refresh = () => workspace<{ added: number; unavailable: number; versions: Record<string, string> }>({ action: "sync-courses" });
	const first = await refresh();
	assert.equal(first.unavailable, 0);
	assert.equal(first.added, 1);
	const [course] = Object.keys(first.versions);
	assert.ok(course);
	assert.equal((await workspace()).courses[course]?.permission, "read-only");
	const history = () => workspace<History>({ action: "sync-history", course, space });
	assert.equal((await history()).attempts[0]?.confidence, 90);
	assert.equal((await history()).plan?.nodes[1]?.status, "current");
	assert.equal((await send(workspacePath, { action: "sync-history", course, space: "another" })).status, 409);
	const mastery = await workspace<MasteryEntry[]>({ action: "mastery", space });
	assert.ok(mastery.some(e => e.name === "复合函数" && e.attempts[0]?.correct === false));
	const pending = () => workspace<RetestPage>({ action: "retest-list", space, status: "pending" });
	const ref = (await pending()).selectable[0]!;
	assert.equal(ref.id, snap.attempts[0]!.id);
	await workspace({ action: "retest-record", ...ref, space, expected: null, outcome: "independent", answer: "外层" });
	assert.equal(withBook(root, b => b.view(id)?.attempts[0]?.review?.outcome, db), "independent");
	await restart();
	assert.equal((await refresh()).added, 0);
	assert.equal((await pending()).total, 0);
	assert.equal(fixture.requests.length, 0, "discovery and reading history must never start a model turn");

	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "sync-test";
	await api("/api/dsh-providers", { action: "add", provider, name: "Fixture", baseURL: fixture.endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	for (const text of ["继续上一课", "再举个例子"]) {
		await (await api("/api/chat", { chatId: course, input: { type: "text", text } })).text();
		assert.match(await (await api("/api/chats/" + course + "/stream")).text(), /\[DONE\]/);
	}
	assert.equal(fixture.requests.length, 2);
	for (const turn of fixture.requests) {
		const prompt = JSON.stringify(turn.messages);
		assert.equal(prompt.split("同一门课在其他课堂中的历史摘录").length, 2);
		assert.ok(prompt.includes("已完成复合"));
		assert.ok(!prompt.includes("private-trace"));
	}
	const back = withBook(root, book => book.view(id, snap.source), db)!;
	assert.equal(back.rows.filter(r => r.who === "user").length, 2);
	assert.ok(back.rows.some(row => row.text.includes("桌面回复2")));
	assert.ok(!JSON.stringify(back.rows).includes("已完成复合"));
	assert.equal((await history()).rows.length, snap.rows.length);
	assert.equal((await refresh()).added, 0);
	assert.deepEqual(await readdir(root), []);
});
