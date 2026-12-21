import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { RetestPage, RetestRef } from "../../src/core/dsh-workspace.ts";
import { activeProblemOccurrenceOf } from "../../src/core/native-messages.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

type Reply = string | { name: string; input: object };
const next = { type: "next" };
const start = { type: "text", text: "按顺序练习。" };
const wrap = { type: "text", text: "这组结束了，请小结。" };
const finish = { name: "mark_lesson_complete", input: {} };
const problem = (statement: string) => ({
	name: "problem", input: { statement, mode: "recall", modelSolution: "不应发送给笔记助教的私有参考解" },
});
const grade = (outcome: string, options: { rung?: string; endsSet?: boolean } = {}) => ({
	name: "conclude", input: { outcome, verdict: "本题批改记录", rung: null, missClass: null, retest: false, ...options },
});

test("packaged practice notes follow committed grades, explicit wrap-up and the real review boundary", { timeout: 120_000 }, async t => {
	const replies: Reply[] = [];
	const updates: string[] = [];
	let unexpected = 0;
	const fixture = await tutorFixture(t, n => {
		const request = fixture.requests[n - 1]!;
		if (request.tools?.some(tool => tool.function.name === "problem")) {
			if (!replies.length) unexpected++;
			return replies.shift() ?? "意外的主讲请求";
		}
		if (!JSON.stringify(request.messages).includes("持续维护同一份课堂笔记")) return "练习";
		const delta = request.messages.findLast(m => (m as { role: string }).role === "user" && JSON.stringify(m).includes("本课记录："));
		assert.ok(delta);
		updates.push(JSON.stringify(delta));
		const checkpoint = updates.length;
		const appendix = "## 练习复盘 " + checkpoint + "\n\n本次订正记录";
		if (checkpoint === 1) return "[[进展]]\n提示后完成乘法。\n[[追加]]\n" + appendix + "\n\n下一题待完成。";
		if (checkpoint === 2) {
			const found = /\[(\d+)\] 下一题待完成。/.exec(updates[1]!);
			assert.ok(found, "reopened session must see the dated statement from the previous checkpoint");
			return "[[进展]]\n五个六未解决。\n[[修订 " + found[1] + "]]\n尝试了五个六，仍需巩固。\n[[追加]]\n" + appendix;
		}
		return "[[进展]]\n整理至复盘 " + checkpoint + "。\n[[追加]]\n" + appendix;
	});
	const { api, workspace, restart, select } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "数学练习");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const provider = "practice-notes";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "Fixture", baseURL: fixture.endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision, key: "local-fixture" });
	const slot = { model: { provider, id: "tutor" } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");

	async function create(title: string, notes: boolean, items?: RetestRef[]) {
		const { id } = await (await api("/api/chats", { title, kind: "practice", workspace: { space: space.id, mode: "learn" },
			...(items && { retestBatch: { order: "list", items } }) })).json();
		await workspace({ action: "course", course: id, permission: "workspace-write", notes });
		return id as string;
	}
	async function turn(course: string, input: object, ...script: Reply[]) {
		replies.push(...script);
		await (await api("/api/chat", { chatId: course, input })).text();
		const stream = await (await api("/api/chats/" + course + "/stream")).text();
		assert.match(stream, /\[DONE\]/);
		assert.doesNotMatch(stream, /"type":"error"/);
		assert.deepEqual(replies, [], "the complete scripted teacher turn should be consumed");
		assert.equal(unexpected, 0, "no automatic follow-up teacher requests");
	}
	async function answer(course: string, text: string, ...script: Reply[]) {
		const { messages } = await (await api("/api/chats/" + course)).json();
		const occurrence = activeProblemOccurrenceOf(messages);
		assert.ok(occurrence);
		await turn(course, { type: "thinking", text, problemCallId: occurrence.toolCallId, occurrence }, ...script);
	}
	// Check actual tasks and on-disk Markdown, including the absence of
	// extra queued writes. A generated preview alone does not count.
	async function notes(course: string, sections: number[]) {
		for (let i = 0; i < 160; i++) {
			const jobs = (await workspace()).tasks.filter(j => j.course === course && j.kind === "notes");
			assert.ok(jobs.length <= sections.length, "unexpected extra note task");
			assert.ok(!jobs.some(j => j.status === "failed"), jobs.map(j => j.stage).join(", "));
			if (jobs.length === sections.length && jobs.every(j => j.status === "completed")) {
				if (!jobs.length) return;
				assert.equal(new Set(jobs.map(j => j.file)).size, 1);
				assert.match(jobs[0]!.file!, /课堂笔记\.md$/);
				const file = await readFile(resolve(folder, jobs[0]!.file!), "utf8");
				assert.deepEqual([...file.matchAll(/## 练习复盘 (\d+)/g)].map(m => Number(m[1])), sections);
				assert.equal(file.match(/最新进展 · /g)?.length, 1);
				assert.doesNotMatch(file, /\[\[(?:修订|进展|追加)/);
				if (sections.includes(2)) {
					assert.doesNotMatch(file, /下一题待完成|提示后完成乘法/);
					assert.match(file, /练习复盘 1[\s\S]*尝试了五个六[\s\S]*练习复盘 2/);
				}
				return;
			}
			await wait(150);
		}
		assert.fail("practice notes did not settle");
	}

	const ordinary = await create("整数练习", true);
	await turn(ordinary, start, problem("两个三相加是多少？"));
	await answer(ordinary, "六", grade("solved"), "独立做对。");
	await notes(ordinary, []);
	await turn(ordinary, next, problem("三个四相加是多少？"));
	await answer(ordinary, "请提示", "可以列出加法算式。");
	await notes(ordinary, []);
	await answer(ordinary, "十二", grade("solvedWithHints", { rung: "R1" }), "提示后做对。");
	await notes(ordinary, [1]);
	assert.match(updates[0]!, /易错点.*两个三.*独立完成.*三个四.*练习作答 十二.*提示后完成/);
	await restart();
	await turn(ordinary, next, problem("五个六相加是多少？"));
	await answer(ordinary, "不会，结束这题", grade("surrendered"), "先拆成两组。");
	await notes(ordinary, [1, 2]);
	assert.match(updates[1]!, /易错点.*五个六.*未解决/);
	assert.doesNotMatch(updates[1]!, /两个三|三个四/);
	await turn(ordinary, next, problem("七个八相加是多少？"));
	await answer(ordinary, "五十六", grade("solved", { rung: "R0" }), "收到。");
	await notes(ordinary, [1, 2, 3]);
	assert.match(updates[2]!, /易错点.*七个八.*提示后完成/);
	await turn(ordinary, next, problem("九个十相加是多少？"));
	await answer(ordinary, "九十", grade("solved", { endsSet: true }), "本组完成。");
	await notes(ordinary, [1, 2, 3, 4]);
	assert.match(updates[3]!, /结课整理.*九个十/);
	await turn(ordinary, wrap, finish, "补充总结。");
	await notes(ordinary, [1, 2, 3, 4]);

	const explicit = await create("口算练习", false);
	await turn(explicit, start, problem("一加一是多少？"));
	await answer(explicit, "请讲解", grade("surrendered"), "结果是二。");
	await notes(explicit, []);
	await workspace({ action: "course", course: explicit, notes: true });
	await turn(explicit, next, problem("一加二是多少？"));
	await answer(explicit, "三", grade("solved"), "正确。");
	await notes(explicit, []);
	await turn(explicit, wrap, finish, "整理口算方法。");
	await notes(explicit, [5]);
	assert.match(updates[4]!, /结课整理.*一加二/);
	await turn(explicit, wrap, finish, "再次总结。");
	await notes(explicit, [5]);

	// Reuse only mistakes from the synthetic course above. A premature
	// model-provided endsSet cannot override the real selected batch.
	const page = await workspace<RetestPage>({ action: "retest-list", space: space.id, status: "pending" });
	const items = ["三个四", "五个六"].map(stem => {
		const item = page.items.find(i => i.course === ordinary && i.preview.includes(stem));
		assert.ok(item);
		return { id: item.id, course: item.course };
	});
	const batch = await create("整数复测", true, items);
	await turn(batch, start, problem("模型改写的练习甲"));
	await answer(batch, "十二", grade("solved", { endsSet: true }), "先完成一题。");
	await notes(batch, []);
	await turn(batch, next, problem("模型改写的练习乙"));
	await answer(batch, "三十", grade("solvedWithHints", { rung: "R1" }), "复测结束。");
	await notes(batch, [6]);
	assert.match(updates[5]!, /结课整理.*三个四.*五个六.*提示后完成/);
	assert.doesNotMatch(updates[5]!, /模型改写|不会，结束这题/);
	await turn(batch, { type: "text", text: "再讲讲怎么算。" }, "可以用乘法。");
	await notes(batch, [6]);
	assert.equal(updates.length, 6);
	assert.doesNotMatch(updates.join(""), /不应发送给笔记助教的私有参考解/);
});
