import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, GraphNode } from "../../src/core/contracts.ts";
import { emit, subscribe, type ServerEvent } from "../../src/core/events.ts";
import { chooseLane, assistantGroups, sumAssistantUsage, assistantIntent, backgroundRequest } from "../../src/core/dsh-workspace.ts";
import { mergeNote } from "../../src/core/dsh-merge.ts";
import { browseWorkspace, writeNote, workspaceFile } from "../../src/server/dsh-files.ts";
import { CourseDirectory, hashText, relativeName, resolveMember } from "../../src/server/dsh-workspaces.ts";
import { AssistantQueue } from "../../src/server/dsh-assistants.ts";
import { assistantStatusTool } from "../../src/server/dsh-delegate.ts";
import { noteEvent, practiceNoteEvent } from "../../src/server/dsh-note-events.ts";
import { latestLessonTurnEnded } from "../../src/core/native-messages.ts";
import { appendNote, buildNote, lessonExcerpt, managedSection, noteChange, taskUsage, updateNote } from "../../src/server/dsh-task-context.ts";
import { reviewNote } from "../../src/server/dsh-note-revision.ts";
import { collectEvidence, planTopics, teachingAttempts } from "../../src/server/dsh-evidence.ts";

function fixture(t: TestContext) {
	const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "lh-workspace-")));
	const math = join(root, "高数"), other = join(root, "机器学习");
	fs.mkdirSync(math); fs.mkdirSync(other);
	t.after(() => {
		assert.equal(resolve(root, ".."), fs.realpathSync.native(tmpdir()));
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const dir = new CourseDirectory(join(root,"data"));
	const a = dir.register(math);
	dir.birth("class1","workspace-write");
	const b = dir.register(other);
	dir.birth("class2","read-only");
	return { root, dir, math, other, a, b };
}

test("fixed binding, per-space output, stable names and two levels of defaults", t => {
	const { dir, root, math, a, b } = fixture(t);
	assert.equal(dir.read().courses.class1?.mode, "learn");
	assert.equal(dir.read().courses.class1?.spaceId, a.id);
	assert.equal(dir.read().courses.class2?.spaceId, b.id);
	assert.throws(() => dir.bind(["first","class1"], b.id,"workspace-write"));
	assert.equal(dir.read().courses.first, undefined);
	dir.edit(x => { x.flavor.mode = "smart"; x.flavor.autoNotes = true; x.spaces[0]!.output = "课堂/笔记"; });
	dir.birth("class3","read-only");
	assert.equal(dir.read().courses.class3?.mode, "smart");
	assert.equal(dir.read().courses.class3?.notes, true);
	assert.equal(dir.read().courses.class1?.notes, false);
	assert.equal(dir.output("class1","导数/切线").directory, "课堂/笔记/导数 切线");
	assert.equal(dir.output("class1","renamed").directory, "课堂/笔记/导数 切线");
	assert.equal(dir.register(math).id, a.id);
	dir.birth("class4","workspace-write");
	assert.equal(dir.output("class4","导数 切线").directory, "课堂/笔记/导数 切线 (2)");
	assert.equal(new CourseDirectory(join(root,"data")).read().courses.class1?.folder, "导数 切线");
	dir.birth("fork","read-only","class2");
	assert.equal(dir.read().courses.fork?.spaceId, b.id);
});

test("pure teaching, delivery and per-turn smart corrections", t => {
	const { dir } = fixture(t);
	const smart = { mode: "smart" } as const;
	assert.equal(chooseLane(smart, "顺手做个动画，我继续答题", true), "learn");
	assert.equal(chooseLane(smart, "先别讲了，我们一起改动画", true), "create");
	assert.equal(chooseLane(smart, "请给我一个例子", true), "learn");
	assert.equal(chooseLane(smart, "写一个切线网页", false), "create");
	assert.equal(chooseLane({mode:"learn"}, "暂停讲课，一起改网页", true), "learn");
	assert.equal(chooseLane({mode:"create"}, "教我", false), "create");
	dir.edit(x => { x.courses.class1!.mode = "smart"; x.courses.class1!.nextLane = "create"; });
	const prepare = (input?: string) => dir.prepareRoute("class1", dir.read().courses.class1!, input, true);
	assert.equal(prepare("再讲一遍").mode, "create"); // abandoned open
	assert.equal(dir.read().courses.class1?.nextLane, "create");
	prepare("再讲一遍").commit();
	assert.equal(prepare().mode, "create");
	assert.equal(prepare("再讲一遍").mode, "learn");
	const stale = prepare("再讲一遍");
	dir.edit(x => { x.courses.class1!.nextLane = "learn"; });
	assert.throws(() => stale.commit(), /设置已改变/);
	prepare().commit();
	assert.equal(dir.read().courses.class1?.nextLane, "learn");
	assert.equal(dir.read().courses.class1?.mode, "smart");
	assert.equal(assistantIntent("把例题和我刚才的错误记下来"), "notes");
	assert.equal(assistantIntent("顺便做个网页"), "work");
	assert.equal(assistantIntent("不要再整理笔记了"), undefined);
	assert.equal(assistantIntent("根据错题做一份复习讲义"), "handout");
	assert.deepEqual(backgroundRequest(smart, "顺便做一个可视化网页，不用打断上课"), {kind:"work", handout:false});
	assert.deepEqual(backgroundRequest(smart, "把这节课整理进我的 Obsidian，再根据错题做一份复习讲义"), {kind:"notes", handout:true});
	assert.deepEqual(backgroundRequest(smart, "把讲义整理成笔记"), {kind:"notes", handout:false});
	assert.deepEqual(backgroundRequest(smart, "把笔记整理成复习讲义"), {kind:"handout", handout:false});
	assert.equal(backgroundRequest({ ...smart, nextLane:"create" }, "顺便制作一份讲义"),undefined);
	assert.equal(backgroundRequest(smart, "不要做网页"),undefined);
	assert.equal(backgroundRequest(smart, "不必整理笔记"), undefined);
	assert.equal(backgroundRequest(smart, "暂停讲课，你来接手后台做的网页"), undefined);
	assert.equal(backgroundRequest({ ...smart, nextLane:"create" }, "让助教后台整理笔记"), undefined);
	assert.deepEqual(backgroundRequest(smart, "让助教直接做个网页"), {kind:"work", handout:false});
	assert.equal(backgroundRequest(smart, "教我微积分，顺便写一份笔记"),undefined);
	assert.equal(backgroundRequest(smart, "读这份讲义，出一道题，顺便把例题写进笔记"), undefined);
	assert.equal(backgroundRequest(smart, "先读课程资料.txt，再整理笔记"), undefined);
	assert.equal(backgroundRequest(smart, "Read the attached file and make notes"), undefined);
	assert.equal(backgroundRequest(smart, "读一下课程资料.txt，出一道题，顺便把切线整理成讲义。"), undefined);
	assert.equal(backgroundRequest(smart, "Quiz me and create a study guide in the background."), undefined);
	assert.equal(chooseLane(smart, "不要暂停讲课，顺便做个动画", true), "learn");
	assert.deepEqual(backgroundRequest(smart, "不要暂停讲课，顺便做个动画"), {kind:"work", handout:false});
	assert.equal(chooseLane(smart, "Don't pause the lesson, make a graph in the background.", true), "learn");
	assert.equal(chooseLane(smart, "暂停上课，我们一起写这份讲义", true), "create");
	assert.equal(backgroundRequest(smart, "暂停上课，我们一起写这份讲义"), undefined);
});

test("disk edits, links, stale revisions, hidden files and restricted writes", t => {
	const { a, math, other } = fixture(t);
	for (const bad of ["..",".","../notes","a\\..\\b","/tmp","C:\\Temp","f.md:alt","a./b",".DSHLearn/data","nul.txt"]) assert.throws(() => relativeName(bad));
	const src = join(other,"external.md");
	fs.writeFileSync(src,"private");
	fs.symlinkSync(other,join(math,"link"),process.platform === "win32" ? "junction" : "dir");
	fs.linkSync(src, join(math,"double.md"));
	fs.writeFileSync(join(math,".env"),"hidden");
	assert.throws(() => resolveMember(a, "link/external.md"));
	assert.throws(() => workspaceFile(a, "double.md"));
	assert.throws(() => workspaceFile(a, ".env"));
	assert.equal(browseWorkspace(a,"").length, 0);
	const file = "DSHLearn/课/课堂笔记.md";
	const fresh = workspaceFile(a, file);
	assert.throws(() => writeNote(a,"read-only",fresh,"new"));
	assert.ok(!fs.existsSync(join(math,"DSHLearn")));
	const saved = writeNote(a, "workspace-write", fresh, "a\r\nb\r\nc");
	assert.ok(saved.ok);
	assert.equal(writeNote(a, "workspace-write", fresh, "stale").ok, false);
	fs.writeFileSync(join(math,file),"A\r\nb\r\nc");
	const merged = writeNote(a,"workspace-write",saved.file,"a\r\nb\r\nC");
	assert.ok(merged.ok && merged.merged);
	assert.equal(merged.file.text,"A\r\nb\r\nC");
	assert.equal(writeNote(a, "workspace-write", saved.file, "a\nb\nZ").ok, false);
	assert.equal(workspaceFile(a, file).text, merged.file.text);
	assert.throws(() => writeNote(a, "workspace-write", {...merged.file, text:"forged"}, "x"));
	assert.ok(!mergeNote("a\nb","a\nx\nb","a\ny\nb").ok);
	assert.deepEqual(mergeNote("a\nb","a\nx\nb","a\nx\nb"),{ ok:true, text:"a\nx\nb" });
	assert.ok(!mergeNote("a\nb\nc","a\nB\nc","a\nz\nc").ok);
	assert.equal(fs.readFileSync(src,"utf8"),"private");
});

function graded() {
	return { id:"class1", title:"导数和切线", messages:[
		{ role:"user", id:"user", content:"我会算斜率" },
		{ role:"assistant", id:"p", content:[{ type:"thinking", thinking:"hidden" }, { type:"text", text:"来试一试" },
			{ type:"toolCall", id:"q", name:"probe", arguments:{ question:"切点斜率？", correctAnswer:"secret" } }] },
		{ role:"toolResult", id:"r", toolCallId:"q", details:{ kind:"quiz", confidence:80, correct:false, answeredAt:"2026-12-16T10:00:00Z", text:"3" } },
	]} as unknown as ChatRecord;
}

test("evidence is associated with an actual exchange, never applied course-wide", () => {
	const record = graded();
	const nodes = [{id:"a", name:"导数", provenance:[{ chatId:"class1", messageId:"p" }]},
		{id:"b",name:"极限",provenance:[{chatId:"class1",messageId:""}]}] as GraphNode[];
	const entries = collectEvidence(nodes,[record]);
	assert.deepEqual(entries[0]?.attempts,[{course:"class1", time:Date.parse("2026-12-16T10:00:00Z"), correct:false, confidence:"80%"}]);
	assert.deepEqual(entries[1]?.attempts, []);
	const text = lessonExcerpt(record);
	assert.match(text,/切点斜率/); assert.match(text,/错误/); assert.doesNotMatch(text,/secret|hidden/);
	const note = buildNote("手写段落", "第一个要点", "导数");
	assert.equal(managedSection(note)?.content, "第一个要点");
	assert.match(buildNote(note,"新要点","导数"),/^手写段落/);
	assert.equal(collectEvidence([], [record])[0]?.name,"导数和切线");
});

test("cue-prone history keeps the grade but gives priority to clean transfer evidence", () => {
	const record = graded();
	const pose = record.messages[1]!;
	assert.ok(pose.role === "assistant");
	const call = pose.content[2]!;
	assert.ok(call.type === "toolCall");
	call.arguments = { question: "切点斜率？", options: [{ label: "1" }, { label: "2" }, { label: "3，因为代入后为三" }],
		correctAnswer: "3，因为代入后为三", explanation: "secret explanation" };
	const baseline = JSON.stringify(record);
	const entry = collectEvidence([], [record])[0]!;
	const weak = entry.attempts[0]!;
	assert.deepEqual(weak, { course: "class1", time: Date.parse("2026-12-16T10:00:00Z"), correct: false, confidence: "80%", weakEvidence: true });
	assert.match(teachingAttempts(entry)[0]!, /错误.*仅供参考.*复测/);
	assert.doesNotMatch(teachingAttempts(entry)[0]!, /80%/);
	assert.match(lessonExcerpt(record), /错误，选项有提示/);
	assert.doesNotMatch(lessonExcerpt(record), /secret|因为代入|自评把握度/);
	assert.equal(JSON.stringify(record), baseline);
	for (let i = 1; i <= 3; i++) entry.attempts.push({ course: "class1", time: weak.time - i, correct: true, confidence: "75%" });
	assert.equal(teachingAttempts(entry).length, 3);
	assert.ok(teachingAttempts(entry).every(text => text.includes("正确（自评 75%）")));
	assert.equal(entry.attempts[0], weak, "student history keeps chronological order");
});

async function settled(f: () => boolean) {
	for (let i=0; i<100 && !f(); i++) await wait(20);
	assert.ok(f());
}
test("note usage distinguishes unreported, partial and explicit cache zero; groups are scoped to course and file", () => {
	const a = taskUsage([{ inputTokens: 8, outputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 3 }, null])!;
	const b = taskUsage([{ inputTokens: 9, outputTokens: 1, cacheReadTokens: 0 }, { inputTokens: 3, outputTokens: 2, totalTokens: 7 }])!;
	assert.deepEqual(sumAssistantUsage([a,b]), { calls: 4, reported: 3, input: 33, output: 7, total: 42, cacheReports: 2, cacheRead: 10 });
	assert.equal(taskUsage([]), undefined);
	assert.equal(taskUsage([null])?.reported, 0);
	const info = { id: "a", kind: "notes", title: "notes", spaceId: "s", course: "c", file: "notes.md",
		stage: "", status: "completed", permission: "workspace-write", created: 1, updated: 2 } as const;
	const groups = assistantGroups([info, { ...info, id: "b", status: "conflict" }, { ...info, id: "c", course: "different" },
		{ ...info, id: "d", spaceId: "different" }, { ...info, id: "e", kind: "work" }, { ...info, id: "f", file: "different" }]);
	assert.deepEqual(Array.from(groups.values(), items => items.map(t => t.id)), [["a", "b"], ["c"], ["d"], ["e"], ["f"]]);
	assert.equal(appendNote("先前", "先前\n\n新段落"), "先前\n\n新段落");
	assert.equal(appendNote("先前\n\n新段落", "新段落"), "先前\n\n新段落");
	assert.equal(appendNote("起点\r\n\r\n上节回顾", "上节回顾\n\n本课新增"), "起点\n\n上节回顾\n\n本课新增");
	assert.equal(appendNote("清单\n- 重复", "- 重复\n- 新项目"), "清单\n- 重复\n\n- 重复\n- 新项目");
	assert.equal(appendNote("先前", "先前\n\n<!-- no-change -->"), "先前");
	assert.equal(appendNote("先前", "<!-- no-change -->"), "先前");
	assert.equal(noteChange("原段落", "原段落\n## 切线\n- 斜率等于[导数](hidden)"), "切线 · 斜率等于导数");
});

test("automatic notes resume only a verified same-course receipt, append deltas and preserve outside edits across restart", async t => {
	const { dir, math } = fixture(t);
	const record = graded();
	const add = (id: string) => record.messages.push({ role: "user", id, content: "增量 " + id } as ChatRecord["messages"][number]);
	const prompts: { session: string; text: string; inputId: string }[] = [];
	let model = "offline", differentTail = false;
	const answers = ["第一段", "第二段", "<!-- no-change -->", "换模型", "另开会话", "补充段落"];
	const deps = {
		courses: dir, read: () => record, model: async () => ({provider: "test", model}),
		runtime: () => ({
			open: async (_: unknown, resume: boolean) => resume ?
				{ receipt: { inputId: differentTail ? "not-the-request" : prompts.at(-1)?.inputId }, batch: { questions: [] } } : {},
			release: async () => {},
			prompt: async (session: string, value: { text: string; inputId: string }) => {
				prompts.push({ session, ...value });
				return { text: answers.shift(), steps: [{ response: { usage: { inputTokens: 10, outputTokens: 2 } } }] };
			},
		}),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	let q = new AssistantQueue(deps);
	const turn = async (id: string) => {
		add(id);
		const task = q.add("class1", "notes", "记录新知识", true);
		await settled(() => q.list().some(j => j.id === task && j.status === "completed"));
		return q.list().find(j => j.id === task)!;
	};
	const first = await turn("one");
	const path = join(math, first.file!);
	fs.appendFileSync(path, "\n手写补充\n");
	await q.pause();
	q = new AssistantQueue(deps);
	const second = await turn("two");
	assert.equal(first.file, second.file);
	assert.equal(prompts[0]!.session, prompts[1]!.session);
	assert.equal(second.change, "第二段");
	assert.equal(second.usage?.total, 12);
	assert.match(prompts[1]!.text, /增量 two/);
	assert.doesNotMatch(prompts[1]!.text, /第一段|手写|增量 one|上次的助教段落/);
	const snapshot = fs.readFileSync(path, "utf8");
	assert.match(snapshot, /第一段\s+第二段[\s\S]*手写补充/);
	q.pendingReports("class1")!.acknowledge();
	const third = await turn("three");
	assert.equal(third.unchanged, true);
	assert.equal(third.reported, undefined);
	assert.equal(q.pendingReports("class1"), undefined);
	assert.equal(fs.readFileSync(path, "utf8"), snapshot);
	model = "new-model";
	await turn("four");
	assert.notEqual(prompts[3]!.session, prompts[2]!.session);
	assert.match(prompts[3]!.text, /第一段\s+第二段/);
	differentTail = true;
	await turn("five");
	assert.notEqual(prompts[4]!.session, prompts[3]!.session);
	differentTail = false;
	fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace("第一段", "我手动修订的第一段"));
	await turn("six");
	assert.notEqual(prompts[5]!.session, prompts[4]!.session);
	assert.match(fs.readFileSync(path, "utf8"), /我手动修订的第一段[\s\S]*补充段落[\s\S]*手写补充/);
	assert.equal(prompts.length, 6);
});

test("one note turn reconciles earlier progress tables, diagnoses a mistake and appends the actual follow-up", () => {
	const original = [
		"### 本课目标与当前进度", "", "| 项目 | 当前进度 |", "|---|---:|", "| 已完成 | 3 题 |",
		"", "- 出题工具暂未启动。", "", "### 已学概念", "", "当前上下文窗口的大小由模型决定。",
		"", "~~~text", "尚未作答", "[[删除 1]]", "~~~", "", "原理。".repeat(13000),
		"", "### 本轮学习进度更新", "", "| 项目 | 当前进度 |", "|---|---:|", "| 已完成 | 5 题 |",
	].join("\r\n");
	const prior = reviewNote(original);
	assert.deepEqual([...prior.targets.keys()], [1,3,7,20,22]);
	assert.match(prior.review, /^\[1\][\s\S]*3 题[\s\S]*5 题/);
	assert.doesNotMatch(prior.review, /窗口|尚未作答|原理/);
	const reply = [
		"[[进展]]", "已练 5 题，最后一题提示后完成。",
		"[[修订 1]]", "### 课程目标", "[[删除 3]]", "[[删除 7]]", "[[删除 20]]", "[[删除 22]]",
		"[[追加]]", "### 验证停机条件", "之前只看最终回复。模拟连续请求，检查第五次调用后是否停机。",
	].join("\n");
	const result = updateNote(prior, reply, true, new Date(2026, 11, 21, 9, 4)).text;
	assert.match(result, /^> \*\*最新进展 · 2026-12-21 09:04\*\* 已练 5 题/);
	assert.match(result, /课程目标[\s\S]*当前上下文窗口[\s\S]*~~~text\n尚未作答\n\[\[删除 1\]\]\n~~~[\s\S]*验证停机条件/);
	assert.doesNotMatch(result, /当前进度|学习进度更新|出题工具|\[\[修订|\[\[追加|3 题/);
	assert.equal(result.match(/原理。/gu)?.length, 13000);
	const later = updateNote(reviewNote(result), "[[进展]] 复测独立通过。\n[[追加]]\n### 复测\n能区分终止与成功。", false, new Date(2026, 11, 22, 11, 20)).text;
	assert.equal(later.match(/最新进展/gu)?.length, 1);
	assert.match(later, /2026-12-22 11:20[\s\S]*第五次[\s\S]*能区分终止/);
	assert.doesNotMatch(later, /2026-12-21|已练 5 题/);
	assert.doesNotMatch(noteChange(result, later)!, /最新进展|2026/);
	assert.equal(updateNote(reviewNote(later), "<!-- no-change -->", true).text, later);
	const saved = buildNote("我的手记\r\n", later, "课程");
	assert.ok(saved.startsWith("我的手记\r\n"));
	assert.doesNotMatch(saved, /(?<!\r)\n/);
});

test("a long plan leaves room for the latest progress and only indexed lines can be changed", () => {
	const old = [
		"### 当前题目：第 5 题", "", "原题中的条件。", "", "**后续路线**：", "1. 讨论边界。",
		"2. " + "例子。".repeat(5000), "", "---", "", "永远保留的结论。", "", "### 课程进度", "已完成 25 题。",
	].join("\n");
	const review = reviewNote(old);
	assert.ok(review.review.length <= 12000);
	assert.match(review.review, /当前题目[\s\S]*后续路线[\s\S]*讨论边界[\s\S]*已完成 25 题/);
	assert.doesNotMatch(review.review, /例子|永远保留/);
	const next = updateNote(review, [
		"[[进展]]", "已完成 25 题。", "[[修订 1]]", "### 第 5 题", "[[删除 5]]", "[[删除 6]]",
		"[[删除 7]]", "[[删除 11]]", "[[删除 13]]", "[[删除 14]]", "[[删除 0]]", "[[追加]]", "小结。",
	].join("\n"), true).text;
	assert.equal(next.match(/已完成 25 题/g)?.length, 1);
	assert.equal(next.match(/例子。/g)?.length, 5000);
	assert.match(next, /### 第 5 题[\s\S]*原题中的条件[\s\S]*永远保留的结论[\s\S]*小结/);
	assert.doesNotMatch(next, /当前题目|后续路线|讨论边界|课程进度|\[\[/);
	const list = reviewNote("- 原题\n- 下一题待完成\n\n---\n\n复习要点");
	assert.equal(updateNote(list, "[[删除 2]]", true).text, "- 原题\n\n---\n\n复习要点");
});

test("a resumed note session corrects the old tense in place in one call and retains the actual example", async t => {
	const { dir, math } = fixture(t);
	const record = graded();
	const turns: {session: string; text: string; inputId: string}[] = [];
	const deps = {
		courses: dir, read: () => record, model: async () => ({ provider: "fixture", model: "offline" }),
		runtime: () => ({
			open: async (spec: { instructions: string }, resume: boolean) => {
				assert.match(spec.instructions, /更新全文时态[\s\S]*具体题设[\s\S]*\[\[修订/);
				return resume ? { receipt: { inputId: turns.at(-1)?.inputId } } : {};
			},
			release: async () => {},
			prompt: async (session: string, input: { text: string; inputId: string }) => {
				turns.push({ session, ...input });
				if (turns.length === 1) return { text: "[[进展]] 尚未结课。\n[[追加]]\n### 切线\n\n代入前先求导。\n\n待验证斜率的求法。" };
				const target = /\[(\d+)\] 待验证斜率的求法。/.exec(input.text);
				assert.ok(target);
				return { text: "[[进展]] 已完成验证。\n[[修订 " + target[1] + "]]\n当时把函数值当斜率，重算后已纠正。\n[[追加]]\n### 结课小结\n在 x = 2 处用 2x 得到 4。" };
			},
		}),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const q = new AssistantQueue(deps);
	t.after(() => q.pause());
	dir.edit(state => { state.courses.class1!.notes = true; });
	q.advance("class1", "mistake");
	await settled(() => q.list()[0]?.status === "completed");
	const file = join(math, q.list()[0]!.file!);
	fs.appendFileSync(file, "\n我的批注保留在这里。\n");
	record.messages.push({ id: "follow", role: "user", content: "我先求导得 2x，再代入 2 得 4。", timestamp: Date.now() });
	q.advance("class1", "closing");
	await settled(() => q.list().filter(job => job.status === "completed").length === 2);
	assert.equal(turns.length, 2);
	assert.equal(turns[0]!.session, turns[1]!.session);
	assert.match(turns[1]!.text, /结课整理[\s\S]*待验证斜率[\s\S]*我先求导/);
	assert.doesNotMatch(turns[1]!.text, /我的批注|代入前先求导|切点斜率|上次的助教段落/);
	const saved = fs.readFileSync(file, "utf8");
	assert.match(saved, /已完成验证[\s\S]*代入前先求导[\s\S]*重算后已纠正[\s\S]*结课小结[\s\S]*我的批注/);
	assert.doesNotMatch(saved, /待验证斜率|尚未结课|\[\[修订/);
});

test("historical note summaries and tokens come only from receipts and do not rewrite the journal", async t => {
	const { dir } = fixture(t);
	const folder = join(dir.folder, "tasks");
	fs.mkdirSync(folder, { recursive: true });
	const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
	const rows = ids.map((id,i) => JSON.stringify({ id, session:"ta-" + id, course:"class1", kind:"notes", file:"a.md",
		created:i, updated:i, status:"completed", checkpoint:"done", spaceId:"space" }));
	ids.forEach((id,i) => fs.writeFileSync(join(folder,id+".json"),rows[i]!));
	const queue = new AssistantQueue({ courses: dir, runtime: () => assert.fail("never re-run a note"),
		noteReceipt: async (id: string) => ({ text: id === ids[0] ? "old" : "old\nnew", usage:[{ inputTokens:2, outputTokens:3 }] }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0]);
	await settled(() => queue.list().every(t => !!t.usage));
	assert.deepEqual(queue.list().map(t => [t.change, t.usage?.total]), [["new",5], ["old",5]]);
	ids.forEach((id,i) => assert.equal(fs.readFileSync(join(folder,id+".json"),"utf8"),rows[i]));
});

test("assistant reports are acknowledged once per committed batch, scoped to the course and durable", async t => {
	const { dir } = fixture(t);
	const deps = {
		courses: dir, read: () => graded(), model: async () => ({ provider: "test", model: "test" }),
		runtime: () => ({ open: async () => ({}), release: async () => {}, cancel: async () => {},
			prompt: async () => ({ text: "private result" }) }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const queue = new AssistantQueue(deps);
	for (let i = 0; i < 9; i++) queue.add("class1", "work", "任务 " + i);
	queue.add("class2", "work", "另一课的任务");
	await settled(() => queue.list().every(job => job.status === "completed"));
	const notices: ServerEvent[] = [];
	t.after(subscribe(event => { if (event.type === "workspace-changed") notices.push(event); }));
	const snapshot = queue.pendingReports("class1")!;
	const sameBatch = queue.pendingReports("class1")!;
	assert.equal(snapshot.text.match(/private result/g)?.length, 8);
	const before = queue.list();
	assert.ok(before.every(job => job.reported === false));
	assert.deepEqual(notices, []);
	snapshot.acknowledge();
	sameBatch.acknowledge();
	assert.deepEqual(notices, [{ type: "workspace-changed", assistantReportsFor: "class1" }]);
	assert.equal(queue.list().filter(job => job.reported).length, 8);
	assert.deepEqual(queue.list().map(job => [job.id, job.updated]), before.map(job => [job.id, job.updated]));
	await queue.pause();
	const restored = new AssistantQueue(deps);
	assert.equal(restored.list().filter(job => job.reported).length, 8);
	assert.equal(notices.length, 1);
	assert.equal(restored.results("class1").match(/private result/g)?.length, 1);
	restored.pendingReports("class1")!.acknowledge();
	assert.equal(restored.pendingReports("class1"), undefined);
	assert.equal(restored.list().find(job => job.course === "class2")?.reported, false);
	assert.equal(notices.length, 2);
	await restored.pause();
});

test("assistant admission follows live DSH capacity per course and respects depth zero", async t => {
	const { dir } = fixture(t);
	const record = graded();
	const blocks: ReturnType<typeof Promise.withResolvers<string>>[] = [];
	let depth = 1, capacity = 1;
	const queue = new AssistantQueue({
		courses:dir, read: () => record, model: async () => ({provider:"test", model:"offline"}),
		limits: async () => ({ maxDepth:depth, maxActiveSubagents:capacity }),
		runtime: () => ({ open: async () => ({}), cancel: async () => undefined, release: async () => undefined,
			prompt: async () => { const b = Promise.withResolvers<string>(); blocks.push(b); return {text:await b.promise}; } }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0]);
	const first = queue.add("class1","work","查询资料甲");
	const second = queue.add("class1","work","查询资料乙");
	const third = queue.add("class2","work","查询资料丙");
	const state = (id:string) => queue.list().find(t => t.id === id)?.status;
	await settled(() => blocks.length === 2);
	assert.equal(state(first),"running");
	assert.equal(state(second),"queued");
	assert.equal(state(third),"running");
	capacity = 2;
	queue.refreshLimits();
	await settled(() => blocks.length === 3);
	assert.equal(state(second),"running");
	for (const b of blocks) b.resolve("完成");
	await settled(() => queue.list().every(t => t.status === "completed"));
	depth = 0;
	const blocked = queue.add("class1","work","查询资料丁");
	await settled(() => state(blocked) === "failed");
	assert.equal(queue.list().find(t => t.id === blocked)?.reported, undefined);
	assert.match(queue.list().find(t => t.id === blocked)!.stage,/委派深度/);
	assert.equal(blocks.length,3);
	depth = 1;
	queue.resolve(blocked,"resume");
	await settled(() => blocks.length === 4);
	blocks[3]!.resolve("完成");
	await settled(() => state(blocked) === "completed");
});
test("workers respect course downgrades during model selection and session opening", async t => {
	const { dir } = fixture(t);
	const setAccess = (permission: "read-only" | "workspace-write") => dir.edit(i => { i.courses.class1!.permission = permission; });
	const opened: string[] = [];
	let prompts = 0;
	const queue = new AssistantQueue({
		courses: dir, read: () => graded(),
		model: async () => {
			if (!opened.length) setAccess("read-only");
			return { provider: "test", model: "offline" };
		},
		runtime: () => ({
			open: async ({ workspace }: { workspace: { permission: string } }) => {
				opened.push(workspace.permission);
				if (opened.length === 2) setAccess("read-only");
			},
			release: async () => {}, prompt: async () => { prompts++; return { text: "完成" }; },
		}),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0]);
	queue.add("class1", "work", "查询资料甲");
	await settled(() => queue.list()[0]?.status === "completed");
	setAccess("workspace-write");
	const second = queue.add("class1", "work", "查询资料乙");
	await settled(() => queue.list().some(job => job.id === second && job.status === "failed"));
	assert.deepEqual(opened, ["read-only", "workspace-write"]);
	assert.equal(prompts, 1);
});

test("long note batches keep early answers, the final mistake and visible teaching within one prompt", () => {
	const record = graded();
	record.messages = [];
	for (let i = 1; i <= 12; i++) {
		record.messages.push(...([
			{ id:"teacher" + i, role:"assistant", content:[
				{ type:"thinking", thinking:"private thought" },
				{ type:"text", text:"例子" + i + "。".repeat(6000) },
				{ type:"toolCall", name:"probe", id:"q"+i, arguments:{ question:"第"+i+"题", correctAnswer:"secret" } },
			] },
			{ id:"grade"+i, role:"toolResult", toolCallId:"q"+i, toolName:"probe", isError:false, details:{ text:"解法"+i, correct:i<12 } },
		] as unknown as ChatRecord["messages"]));
	}
	const excerpt = lessonExcerpt(record);
	assert.ok(excerpt.length <= 32000);
	assert.equal(excerpt.match(/正确/g)?.length, 11);
	assert.match(excerpt, /例子1[\s\S]*第1题　解法1　正确[\s\S]*例子12[\s\S]*第12题　解法12　错误/);
	assert.doesNotMatch(excerpt, /private thought|secret/);
	assert.doesNotMatch(lessonExcerpt(record, "grade6"), /解法6/);
	assert.match(lessonExcerpt(record, "grade6"), /解法7/);
	assert.ok(lessonExcerpt(record, undefined, 160).length <= 160);
	assert.equal(lessonExcerpt(record, undefined, 0), "");
});

test("a failed or dismissed teaching question is not a learning event and an answered one appears just once", () => {
	const record = graded();
	const exchange = (id: string, question: string, result?: Partial<Pick<ToolResultMessage, "details" | "isError">>) => {
		const call = fauxToolCall("quiz", { question, caseMaterial: "材料" + id, correctAnswer: "secret" }, { id: "same" });
		const messages: ChatRecord["messages"] = [{ ...fauxAssistantMessage(call, { stopReason: "toolUse" }), id }];
		if (result) messages.push({ role: "toolResult", id: "r" + id, toolCallId: call.id, toolName: call.name,
			content: [], isError: false, timestamp: Date.now(), ...result });
		return messages;
	};
	record.messages = [
		...exchange("1", "失败的题", { isError: true }),
		...exchange("2", "跳过的题", { details: { dismissed: true } }),
		...exchange("3", "求导", { details: { correct: true, text: "2x" } }),
		...exchange("4", "下一问"),
	];
	const text = lessonExcerpt(record);
	assert.doesNotMatch(text, /失败|跳过|材料[12]|secret/);
	assert.match(text, /材料3[\s\S]*求导　2x　正确[\s\S]*材料4[\s\S]*下一问/);
	assert.equal(text.match(/求导/g)?.length, 1);
	assert.match(lessonExcerpt(record, "3"), /材料3[\s\S]*求导　2x　正确/);
});

test("a grade spanning the note cursor carries only the paired practice problem, material and submitted work", () => {
	const record = graded();
	record.kind = "practice";
	const issue = (n: number, statement: string, isError = false) => [
		{ id: "problem"+n, role: "assistant", content: [{ type: "toolCall", name: "problem", id: "reused",
			arguments: { statement, caseMaterial: "表格"+n, modelSolution: "private" } }] },
		{ id: "ack"+n, role: "toolResult", toolName: "problem", toolCallId: "reused", isError },
	];
	record.messages = [
		...issue(1,"旧题"), ...issue(2,"出题失败",true), ...issue(3,"求合计"),
		{ id: "work", role: "custom", customType: "practice-thinking", details: { problemCallId: "reused", text: "我只算已付款订单" } },
		{ id: "grade", role: "assistant", content: [{ type: "toolCall", name: "conclude", id: "outcome",
			arguments: { outcome: "solvedWithHints", verdict: "正确筛选", solutionReveal: "never emit" } }] },
		{ id: "graded", role: "toolResult", toolName: "conclude", toolCallId: "outcome", isError: false },
		...issue(4, "未答题"),
	] as unknown as ChatRecord["messages"];
	for (const cursor of [undefined, "ack3", "work"]) {
		const context = lessonExcerpt(record, cursor);
		assert.match(context, /表格3[\s\S]*求合计[\s\S]*我只算已付款订单[\s\S]*提示后完成[\s\S]*正确筛选/);
		assert.equal(context.match(/求合计/g)?.length, 1);
		assert.doesNotMatch(context, /private|never emit|未答题|出题失败|旧题|表格[124]/);
	}
	assert.equal(lessonExcerpt(record,"graded"), "");
});

test("practice notes wait for a paired assisted or unresolved grade, or a completed set", () => {
	const record = graded();
	record.kind = "practice";
	const call = (name: string, args: object, isError = false) => ([
		{ role:"assistant", id:"a-"+name, content:[{ type:"toolCall", id:name, name, arguments:args }] },
		{ role:"toolResult", id:"r-"+name, toolName:name, toolCallId:name, isError },
	] as unknown as ChatRecord["messages"]);
	const problem = call("problem", { statement:"计算", modelSolution:"hidden" });
	record.messages = problem;
	assert.equal(practiceNoteEvent(record, 0), undefined);
	for (const outcome of ["solved","solvedWithHints","movedOn","dismissed","surrendered"]) {
		record.messages = [...problem,...call("conclude", { outcome })];
		assert.equal(practiceNoteEvent(record, 2), ["solvedWithHints", "surrendered"].includes(outcome) ? "mistake" : undefined);
		assert.equal(practiceNoteEvent(record, 2, 1), outcome === "dismissed" ? undefined : "closing");
		assert.equal(practiceNoteEvent(record, 4), undefined);
		assert.equal(practiceNoteEvent(record, 4, 1), undefined);
		assert.doesNotMatch(lessonExcerpt(record), /hidden/);
	}
	record.messages = [...problem, ...call("conclude", { outcome: "solved", rung: "R1" })];
	assert.equal(practiceNoteEvent(record, 2), "mistake");
	assert.match(lessonExcerpt(record), /提示后完成/);
	assert.doesNotMatch(lessonExcerpt(record), /独立完成/);
	record.messages = [...problem, ...call("conclude", { outcome: "solved", retest: true })];
	assert.equal(practiceNoteEvent(record, 2), undefined, "scheduling a future retest alone is not a hint");
	record.messages = [...problem, ...call("conclude", { outcome: "solved", endsSet: true })];
	assert.equal(practiceNoteEvent(record, 2), "closing");
	assert.equal(practiceNoteEvent(record, 2, 2), undefined, "an early declaration cannot shorten a selected review set");
	const end = call("mark_lesson_complete", {});
	Object.assign(end[1]!, { details: { ok: true } });
	record.messages.push(...end);
	assert.equal(practiceNoteEvent(record, 4), undefined);
	record.messages = [...problem, ...call("conclude", { outcome: "solved" }), ...end];
	assert.equal(practiceNoteEvent(record, 4), "closing");
	assert.equal(practiceNoteEvent(record, 4, 2), undefined);
	record.messages.push(...end);
	assert.equal(practiceNoteEvent(record, 6), undefined, "no second summary of the same grade");
	record.messages = [...problem, ...call("conclude", { outcome: "solvedWithHints", rung: "R1" }), ...end];
	assert.equal(practiceNoteEvent(record, 2), "closing", "one final review also covers the assisted answer");
	assert.equal(practiceNoteEvent(record, 2, 2), "mistake", "an early wrap cannot close a review batch");
	record.messages.push(...end);
	assert.equal(practiceNoteEvent(record, 6), undefined);
	record.messages = [...problem, ...call("conclude", { outcome: "solved" }, true), ...end];
	assert.equal(practiceNoteEvent(record, 2), undefined);
	record.messages = [...problem,...call("conclude", { outcome:"surrendered" }, true)];
	assert.equal(practiceNoteEvent(record, 2), undefined);
	record.messages = call("conclude", { outcome:"surrendered" });
	assert.equal(practiceNoteEvent(record, 0), undefined);
});

test("automatic notes use new lesson events, not a chat turn count or words in a transcript", () => {
	const messages = (rows: unknown[]) => rows as ChatRecord["messages"];
	const first = messages([{ role:"assistant", id:"opening", content:[{ type:"text", text:"课前说明" },
		{ type:"toolCall", id:"q1", name:"probe", arguments:{} }] }]);
	const next = messages([{ role:"assistant", id:"next", content:[{ type:"text", text:"资料中有「结课」两个字。" }] }]);
	const result = (details: object, id = "q1", isError = false) =>
		messages([{ role:"toolResult", toolName:"probe", id:"grade", toolCallId:id, details, isError }]);
	const marker = (name: string, ok = true) => messages([
		{ role:"assistant", id:name, content:[{type:"toolCall", id:"call", name, arguments:{}}] },
		{ role:"toolResult", id:name + "-result", toolName:name, toolCallId:"call", details:{ok} },
	]);
	const handoff = marker("probe_done"), end = marker("mark_lesson_complete");
	assert.equal(latestLessonTurnEnded([...handoff, ...end, ...next]), true, "a final recap needs no plan");
	assert.equal(latestLessonTurnEnded([...handoff, ...next]), false);
	assert.equal(latestLessonTurnEnded([...end, ...messages([{ role: "user", content: "继续上课" }])]), false);
	assert.equal(latestLessonTurnEnded(marker("mark_lesson_complete", false)), false);
	assert.equal(latestLessonTurnEnded(end.slice(1)), false);
	assert.equal(latestLessonTurnEnded(messages([{ ...end[0], stopReason: "aborted" }, end[1]])), false);
	assert.equal(noteEvent([], [], first), "opening");
	assert.equal(noteEvent(first, [], next), undefined);
	for (const details of [{correct:true}, {correct:true, weakEvidence:true}, {dismissed:true, correct:false}, {}]) {
		assert.equal(noteEvent(first, result(details), next), undefined);
	}
	const wrong = result({ correct:false });
	assert.equal(noteEvent(first, wrong, []), "mistake", "partial batch with another question pending");
	assert.equal(noteEvent(first, wrong, next), "mistake");
	assert.equal(noteEvent(first, result({dontKnow:true}), next), "mistake");
	assert.equal(noteEvent(first, result({correct:false}, "other"), next), undefined);
	assert.equal(noteEvent(first, result({correct:false}, "q1", true), next), undefined);
	assert.equal(noteEvent([...first, ...wrong], wrong, next), undefined);
	assert.equal(noteEvent([...first, ...wrong], [], next), undefined);
	assert.equal(noteEvent(first, wrong, handoff), "handoff");
	assert.equal(noteEvent(first, [], marker("probe_done", false)), undefined);
	assert.equal(noteEvent([...first, ...handoff], [], handoff), undefined);
	assert.equal(noteEvent(first, wrong, end), "closing");
	assert.equal(noteEvent(first, [], end.slice(1)), undefined);
	assert.equal(noteEvent(first, [], marker("mark_lesson_complete", false)), undefined);
	assert.equal(noteEvent([...first, ...end], [], end), undefined);
});

test("a manual wrap-up is one off and coalesces with a pending checkpoint before dispatch", async t => {
	const { dir } = fixture(t);
	const record = graded();
	let calls = 0, busy = true;
	const model = Promise.withResolvers<{ provider: string; model: string }>();
	const prompts: string[] = [];
	const deps = {
		courses: dir, read: () => structuredClone(record), courseBusy: () => busy, model: () => model.promise,
		runtime: () => ({ open: async () => ({}), release: async () => undefined,
			prompt: async (_: string, input: {text: string}) => { prompts.push(input.text); return { text: "整理 " + ++calls }; } }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const q = new AssistantQueue(deps);
	assert.equal(q.advance(record.id, "opening"), undefined);
	assert.throws(() => q.wrapUp(record.id), /老师回复/);
	busy = false;
	const first = q.wrapUp(record.id);
	assert.equal(q.wrapUp(record.id).task, first.task);
	assert.equal(dir.read().courses[record.id]?.notes, false);
	model.resolve({ provider:"test", model:"offline" });
	await settled(() => q.list()[0]?.status === "completed");
	assert.equal(q.wrapUp(record.id).current, true);
	assert.equal(calls, 1);
	assert.equal(q.advance(record.id, "closing"), undefined);
	dir.edit(i => { i.courses[record.id]!.notes = true; i.courses[record.id]!.permission = "read-only"; });
	record.messages.push({ ...record.messages[0]!, id:"more" });
	const queued = q.advance(record.id, "mistake");
	assert.ok(queued);
	assert.equal(q.list()[0]?.status, "approval");
	record.messages.push({ role:"user", id:"last", content:"最后的小结", timestamp:Date.now() } as ChatRecord["messages"][number]);
	assert.equal(q.advance(record.id, "closing"), queued);
	assert.equal(q.wrapUp(record.id).task, queued);
	assert.equal(q.list().length, 2);
	dir.edit(i => { i.courses[record.id]!.permission = "workspace-write"; });
	q.allow(record.id);
	await settled(() => q.list()[0]?.status === "completed");
	assert.equal(calls, 2);
	assert.match(prompts[1]!, /结课整理[\s\S]*最后的小结/);
	assert.equal(new AssistantQueue(deps).wrapUp(record.id).current, true);
	assert.equal(calls, 2);
});

test("a checkpoint arriving while a manual update resolves its model joins the same request", async t => {
	const { dir } = fixture(t);
	const record = graded();
	const prepared = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	const prompts: string[] = [];
	const q = new AssistantQueue({
		courses:dir, read:() => structuredClone(record), model:async () => {
			prepared.resolve(); await resume.promise; return { provider:"test", model:"test" };
		},
		runtime:() => ({ open:async () => ({}), release:async () => {},
			prompt:async (_: string, input: {text:string}) => { prompts.push(input.text); return { text:"新增" }; } }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0]);
	const task = q.add(record.id, "notes", "记录这次的解题思路");
	await prepared.promise;
	record.messages.push({ role:"user", id:"later", content:"补充新例题", timestamp:Date.now() } as ChatRecord["messages"][number]);
	assert.equal(q.advance(record.id,"mistake"), task);
	resume.resolve();
	await settled(() => q.list()[0]?.status === "completed");
	assert.equal(prompts.length, 1);
	assert.match(prompts[0]!, /记录这次的解题思路[\s\S]*补充新例题/);
});

test("assistant approvals, conflict decisions, crash recovery and isolated paths", async t => {
	const { dir, math, other } = fixture(t);
	const record = graded();
	let calls = 0;
	const blocks: ReturnType<typeof Promise.withResolvers<string>>[] = [];
	const deps = {
		courses:dir, read: () => record, model: async () => ({provider:"test", model:"offline"}),
		runtime: () => ({ open: async () => ({}), cancel: async () => undefined, release: async () => undefined,
			prompt: async () => { const blocker = Promise.withResolvers<string>(); blocks.push(blocker); calls++;
				return { text:await blocker.promise }; } }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const queue = new AssistantQueue(deps);
	dir.edit(i => { i.courses.class1!.permission = "read-only"; });
	const id = queue.add("class1","notes","整理本次错误");
	assert.equal(queue.add("class1","notes","也记录我改正后的答案"),id);
	assert.match(queue.detail(id).request,/整理本次错误\n也记录我改正后的答案/);
	assert.equal(queue.list()[0]?.status,"approval");
	assert.equal(calls,0);
	dir.edit(i => { i.courses.class1!.permission = "workspace-write"; });
	queue.allow("class1");
	await settled(() => calls===1);
	assert.equal(queue.list()[0]?.id,id);
	assert.ok(!fs.existsSync(join(math,"DSHLearn")));
	blocks[0]!.resolve("原始段落");
	await settled(() => queue.list()[0]?.status==="completed");
	const file = join(math, queue.list()[0]!.file!);
	assert.match(fs.readFileSync(file,"utf8"),/原始段落/);
	assert.ok(!fs.existsSync(join(other,"DSHLearn")));
	assert.match(queue.results("class1"),/课堂笔记/);
	assert.equal(queue.results("class2"),"");
	assert.equal(fs.readdirSync(join(math,".DSHLearn","tasks")).length,1);
	queue.advance("class1", "mistake");
	await wait(25); assert.equal(calls,1);
	const another = queue.add("class1","notes","补充一段");
	await settled(() => calls===2);
	fs.writeFileSync(file,fs.readFileSync(file,"utf8").replace("原始段落","我修改的版本"));
	blocks[1]!.resolve("助教修改的版本");
	await settled(() => queue.list()[0]?.status==="conflict");
	const diff = queue.detail(another);
	assert.match(diff.current!.text,/我修改的版本/); assert.match(diff.incoming!,/助教修改的版本/);
	assert.throws(() => queue.resolve(another,"merge","stale",diff.incoming!));
	queue.resolve(another,"keep");
	assert.match(fs.readFileSync(file,"utf8"),/我修改的版本/);
	const handout = queue.add("class1","handout","出讲义");
	await settled(() => calls===3);
	await queue.pause();
	blocks[2]!.resolve("unconfirmed");
	const reopened = new AssistantQueue(deps);
	assert.equal(reopened.list().find(j => j.id===handout)?.status, "review");
	await wait(40); assert.equal(calls,3);
	reopened.resolve(handout,"resume");
	await settled(() => calls===4);
	blocks[3]!.resolve("复习讲义");
	await settled(() => reopened.list().find(j => j.id===handout)?.status==="completed");
	assert.equal(fs.readFileSync(join(math,reopened.list().find(j => j.id===handout)!.file!),"utf8"),"复习讲义\n");
	await reopened.pause();
});

test("safe restart points never regenerate or rewrite a confirmed document", async t => {
	const { dir, a, math } = fixture(t);
	const record = graded();
	let calls = 0;
	const deps = {
		courses:dir, read: () => record, model: async () => ({provider:"test", model:"offline"}),
		runtime: () => ({ open: async () => ({}), cancel: async () => undefined, release: async () => undefined,
			prompt: async () => { calls++; return { text:"准备阶段已恢复" }; } }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const stopBeforeDispatch = new AssistantQueue(deps);
	const queued = stopBeforeDispatch.add("class1","handout","开始前重启");
	await stopBeforeDispatch.pause();
	assert.equal(calls,0);
	const recoverIdle = new AssistantQueue(deps);
	await settled(() => recoverIdle.list().find(job => job.id === queued)?.status === "completed");
	assert.equal(calls,1);
	await recoverIdle.pause();

	// Simulate process loss between actual atomic commits using a private
	// fixture journal in the same format produced by the queue.
	const beforeWriting = new AssistantQueue(deps);
	const id = beforeWriting.add("class1","notes","写入前重启");
	await beforeWriting.pause();
	const journal = join(dir.folder,"tasks",id + ".json");
	const task = JSON.parse(fs.readFileSync(journal,"utf8"));
	const text = buildNote("","第二个要点",record.title);
	const base = workspaceFile(a,task.file);
	const savePoint = (checkpoint:string) => fs.writeFileSync(journal,JSON.stringify({ ...task, base, text,
		status:"running", checkpoint, digest:hashText(text) }));
	savePoint("generated");
	const generated = new AssistantQueue(deps);
	await settled(() => generated.list().find(j => j.id === id)?.status === "completed");
	assert.equal(workspaceFile(a,task.file).text,text);
	await generated.pause();

	const file = join(math,task.file);
	const time = new Date("2026-11-01T12:00:00Z");
	fs.utimesSync(file,time,time);
	savePoint("writing");
	const awaitingReceipt = new AssistantQueue(deps);
	assert.equal(awaitingReceipt.list().find(j => j.id === id)?.status,"completed");
	assert.equal(fs.statSync(file).mtimeMs,time.valueOf());
	await awaitingReceipt.pause();
	assert.equal(calls,1);
	const afterReceipt = new AssistantQueue(deps);
	await wait(55);
	await afterReceipt.pause();
	assert.equal(calls,1);
	assert.equal(fs.statSync(file).mtimeMs,time.valueOf());

	fs.writeFileSync(file,"用户重新写了文件。");
	savePoint("writing");
	const uncertain = new AssistantQueue(deps);
	await wait(55);
	assert.equal(uncertain.list().find(j => j.id === id)?.status,"review");
	assert.equal(fs.readFileSync(file,"utf8"),"用户重新写了文件。");
	assert.equal(calls,1);
	await uncertain.pause();
});

test("a title edit waits for the writer, moves the whole verified folder and rebases durable receipts", async t => {
	const { dir, math, a } = fixture(t);
	const record = graded();
	const waitForNote = Promise.withResolvers<string>();
	let calls = 0;
	let speaking = false;
	const deps = {
		courses: dir, read: () => record, courseBusy: () => speaking,
		model: async () => ({ provider: "test", model: "test" }),
		runtime: () => ({ open: async () => ({}), release: async () => {}, cancel: async () => {},
			prompt: async () => ({ text: ++calls === 1 ? await waitForNote.promise : "课堂要点\n补充段落" }) }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const queue = new AssistantQueue(deps);
	t.after(() => queue.pause());
	const task = queue.add(record.id, "notes", "第一次笔记");
	await settled(() => calls === 1);
	const oldPath = queue.detail(task).file!;
	const first = record.title;
	const rename = (title: string) => {
		record.title = title;
		emit("chats-changed", { renamed: { id: record.id, title } });
	};
	rename("第一次改名");
	rename("新 / 课名");
	assert.equal(dir.read().courses.class1?.folder, first);
	fs.mkdirSync(join(math, a.output, "新 课名"), { recursive: true });
	fs.writeFileSync(join(math, a.output, "新 课名", "手写.md"), "同名目录");
	waitForNote.resolve("课堂要点");
	await settled(() => dir.read().courses.class1?.folder === "新 课名 (2)");
	const moved = "DSHLearn/新 课名 (2)/课堂笔记.md";
	assert.equal(queue.detail(task).file, moved);
	assert.ok(!workspaceFile(a, oldPath).exists);
	assert.equal(fs.readFileSync(join(math, a.output, "新 课名", "手写.md"), "utf8"), "同名目录");
	assert.equal(JSON.parse(fs.readFileSync(join(math, ".DSHLearn", "tasks", task + ".json"), "utf8")).path, moved);
	assert.match(queue.results(record.id), /新 课名 \(2\)/);
	assert.deepEqual(queue.folders.preview(a.id), []);
	fs.appendFileSync(join(math, moved), "\n我的手写内容\n");
	fs.writeFileSync(join(math, a.output, "新 课名 (2)", "随笔.md"), "随笔");
	speaking = true;
	rename("短标题");
	assert.equal(queue.detail(task).file, moved);
	speaking = false;
	emit("turn-settled", { chatId: record.id });
	const final = "DSHLearn/短标题/课堂笔记.md";
	assert.equal(queue.detail(task).file, final);
	assert.equal(fs.readFileSync(join(math, a.output, "短标题", "随笔.md"), "utf8"), "随笔");
	assert.match(workspaceFile(a, final).text, /我的手写内容/);
	await queue.pause();
	const resumed = new AssistantQueue(deps);
	t.after(() => resumed.pause());
	assert.equal(resumed.detail(task).file, final);
	const next = resumed.add(record.id, "notes", "第二次笔记");
	await settled(() => resumed.list().find(t => t.id === next)?.status === "completed");
	assert.equal(resumed.detail(next).file, final);
	assert.match(workspaceFile(a, final).text, /补充段落[\s\S]*我的手写内容/);
	assert.equal(assistantGroups(resumed.list()).size, 1);
	assert.equal(calls, 2);
});

test("old folders require an exact preview, reject changed sources and recover a move interrupted after rename", async t => {
	const { dir, math, a } = fixture(t);
	const record = graded();
	const deps = {
		courses: dir, read: () => record, model: async () => ({ provider: "test", model: "test" }),
		runtime: () => ({ open: async () => ({}), release: async () => {}, cancel: async () => {},
			prompt: async () => ({ text: "知识点" }) }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	const initial = new AssistantQueue(deps);
	const task = initial.add(record.id, "notes", "原件");
	await settled(() => initial.list()[0]?.status === "completed");
	const before = initial.detail(task).file!;
	await initial.pause();
	record.title = "新名";
	const preview = new AssistantQueue(deps);
	assert.equal(preview.detail(task).file, before);
	const [row] = preview.folders.preview(a.id);
	assert.ok(row?.revision);
	assert.equal(workspaceFile(a, before).exists, true);
	fs.writeFileSync(join(math, row.to), "占用名字的文件");
	assert.throws(() => preview.folders.apply(record.id, row.revision!));
	dir.edit(i => { i.courses.class1!.permission = "read-only"; });
	assert.match(preview.folders.preview(a.id)[0]!.blocked!, /仅查看/);
	dir.edit(i => { i.courses.class1!.permission = "workspace-write"; });
	const file = join(math, before);
	const text = fs.readFileSync(file, "utf8");
	fs.writeFileSync(file, "无法核实的原件");
	assert.ok(!preview.folders.preview(a.id)[0]!.revision);
	fs.writeFileSync(file, text);
	const approved = preview.folders.preview(a.id)[0]!;
	assert.equal(approved.to, "DSHLearn/新名 (2)");
	preview.folders.apply(record.id, approved.revision!);
	assert.equal(preview.detail(task).file, approved.to + "/课堂笔记.md");
	assert.equal(fs.readFileSync(join(math, row.to), "utf8"), "占用名字的文件");
	await preview.pause();
	const source = join(math, approved.to);
	const stat = fs.statSync(source, { bigint: true });
	record.title = "重启恢复";
	dir.edit(i => { i.moving = { class1: { space: a.id, output: a.output, from: "新名 (2)", to: record.title, identity: String(stat.dev) + ":" + stat.ino } }; });
	assert.throws(() => dir.output(record.id, record.title));
	fs.renameSync(source, join(math, a.output, record.title));
	const repaired = new AssistantQueue(deps);
	assert.equal(repaired.detail(task).file, "DSHLearn/重启恢复/课堂笔记.md");
	assert.equal(workspaceFile(a, repaired.detail(task).file!).text, text);
	assert.equal(dir.read().courses.class1?.folder, record.title);
	assert.equal(dir.read().moving?.class1, undefined);
	for (const title of ["mcp 工具", "MCP 工具"]) {
		record.title = title;
		repaired.folders.renamed(record.id);
		assert.equal(dir.read().courses.class1?.folder, title);
		assert.ok(fs.readdirSync(join(math, a.output)).includes(title));
		assert.equal(repaired.detail(task).file, "DSHLearn/" + title + "/课堂笔记.md");
		assert.equal(workspaceFile(a, repaired.detail(task).file!).text, text);
		assert.equal(dir.read().moving?.class1, undefined);
	}
	await repaired.pause();
});

test("teachers can check only this course's task times without reading payloads or consuming reports", async t => {
	const { dir } = fixture(t);
	const gate = Promise.withResolvers<{ text: string }>();
	const deps = {
		courses: dir, read: graded, model: async () => ({ provider: "test", model: "test" }),
		runtime: () => ({ open: async () => ({}), release: async () => {}, cancel: async () => {}, prompt: () => gate.promise }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	let queue = new AssistantQueue(deps);
	const id = queue.add("class1", "work", "private request");
	await settled(() => queue.taskStatus("class1").tasks[0]?.stage === "助教正在处理");
	const running = queue.taskStatus("class1").tasks[0]!;
	assert.equal(running.status, "running");
	assert.ok(running.startedAt && running.elapsedMs != null && running.elapsedMs >= 0);
	assert.equal(running.finishedAt, null);
	assert.deepEqual(queue.taskStatus("").tasks, []);
	const other = await assistantStatusTool("class2", queue).execute("other", { course: "class1" });
	assert.ok(!JSON.stringify(other).includes(id));
	gate.resolve({ text: "private result" });
	await settled(() => queue.taskStatus("class1").tasks[0]?.status === "completed");
	const done = queue.taskStatus("class1").tasks[0]!;
	assert.equal(done.startedAt, running.startedAt);
	assert.equal(done.elapsedMs, Date.parse(done.finishedAt!) - Date.parse(running.startedAt));
	const seen = JSON.stringify(await assistantStatusTool("class1", queue).execute("own", {}));
	assert.ok(seen.includes(id));
	assert.doesNotMatch(seen, /private|workspace-write|ta-\w/);
	assert.match(queue.results("class1"), /private result/);
	queue.pendingReports("class1")!.acknowledge();
	await queue.pause();
	queue = new AssistantQueue(deps);
	assert.deepEqual(queue.taskStatus("class1").tasks, [done]);
	await queue.pause();
	const path = join(dir.folder, "tasks", id + ".json");
	const old = JSON.parse(fs.readFileSync(path, "utf8"));
	delete old.startedAt;
	delete old.finishedAt;
	fs.writeFileSync(path, JSON.stringify(old));
	queue = new AssistantQueue(deps);
	assert.deepEqual(queue.taskStatus("class1").tasks, [{ ...done, startedAt: null, finishedAt: null, elapsedMs: null }]);
	await queue.pause();
});

test("the common ancestor protects manual edits made before regeneration and only delivered reports are acknowledged", async t => {
	const { dir, math } = fixture(t);
	const record = graded();
	const answers = ["要点一\n要点二", "要点一\n要点二\n要点三", "机器新写第一行\n要点二\n要点三", "新段落"];
	const deps = {
		courses:dir, read: () => record, model: async () => ({ provider:"test",model:"test" }),
		runtime: () => ({open: async () => ({}), release: async () => {}, cancel:async () => {},
			prompt: async () => ({ text:answers.shift() })}),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0];
	let queue = new AssistantQueue(deps);
	const next = async (n:number, status:string) => {
		const id = queue.add("class1","notes","更新第" + n + "次");
		await settled(() => queue.list().find(t => t.id === id)?.status === status);
		return id;
	};
	await next(1,"completed");
	const delivered = queue.pendingReports("class1")!;
	const path = join(math, queue.list()[0]!.file!);
	fs.writeFileSync(path, fs.readFileSync(path,"utf8").replace("要点一","我补了一句"));
	await next(2,"completed");
	assert.match(fs.readFileSync(path,"utf8"),/我补了一句\n要点二\n要点三/);
	delivered.acknowledge();
	assert.deepEqual(queue.list().map(task => task.reported), [false, true]);
	assert.equal(queue.results("class1").match(/课堂笔记\.md/g)?.length,1);
	queue.pendingReports("class1")!.acknowledge();
	await queue.pause();
	queue = new AssistantQueue(deps);
	assert.equal(queue.results("class1"),"");
	const conflict = await next(3,"conflict");
	assert.match(fs.readFileSync(path,"utf8"),/我补了一句/);
	queue.resolve(conflict,"keep");
	fs.writeFileSync(path,"用户改成的一篇独立笔记。");
	await next(4,"conflict");
	assert.equal(fs.readFileSync(path,"utf8"),"用户改成的一篇独立笔记。");
	await queue.pause();
});

test("assistant sees the submitted option label but never the hidden solution or model reasoning", () => {
	const record = graded();
	const result = record.messages.at(-1)!;
	assert.ok(result.role === "toolResult");
	result.details = { kind:"quiz", correct:false, confidence:90, answers:[{label:"斜率为 2", value:"private-value", index:0}],
		committed:"concealed solution", explanation:"hidden prompt", thinking:"student-draft" };
	const body = lessonExcerpt(record);
	assert.match(body,/斜率为 2/);
	assert.doesNotMatch(body,/secret|private-value|concealed|hidden|student-draft/);
});

test("assistant previews retain Markdown headers and expanded detail retains the full answer", async t => {
	const { dir } = fixture(t);
	const answer = "| A | B |\n| --- | --- |\n" + "| 1 | 2 |\n".repeat(450) + "Last row";
	const queue = new AssistantQueue({
		courses: dir, read: () => graded(), model: async () => ({ provider: "test", model: "test" }),
		runtime: () => ({ open: async () => ({}), release: async () => {}, cancel: async () => {},
			prompt: async () => ({ text: answer }) }),
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0]);
	const id = queue.add("class1", "work", "summarize");
	await settled(() => queue.list().find(t => t.id === id)?.status === "completed");
	const preview = queue.list().find(t => t.id === id)?.summary;
	assert.ok(preview?.startsWith("| A | B |") && preview.length <= 4000);
	assert.equal(queue.detail(id).summary, answer);
	await queue.pause();
});

test("course topics keep repeated slugs isolated and never turn a plan into a grade", () => {
	const course = (id: string) => {
		const record = graded();
		record.id = id;
		record.tree = { version: 1, nodes: [{ id: "slope", title: "斜率" }, { id: "limit", title: "极限" }],
			edges: [{ from: "limit", to: "slope" }] };
		const message = record.messages[1]!;
		assert.ok(message.role === "assistant");
		const quiz = message.content[2]!;
		assert.ok(quiz.type === "toolCall");
		quiz.name = "quiz";
		quiz.arguments = { nodeId: "slope" };
		return record;
	};
	const math = course("math"), ml = course("ml");
	ml.messages = [];
	const nodes = [...planTopics(math), ...planTopics(ml)];
	const evidence = collectEvidence(nodes, [math, ml]);
	assert.equal(evidence.length, 4);
	assert.equal(evidence[0]?.id, "plan:math:slope");
	assert.equal(evidence[0]?.attempts[0]?.confidence, "80%");
	assert.ok(evidence.slice(1).every(e => !e.attempts.length));
	assert.equal(planTopics({ ...math, kind: "practice" }).length, 0);
});
