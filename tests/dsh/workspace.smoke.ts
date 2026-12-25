import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { desktopFixture, waitForCourseSpace } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";
import { synthesizeWindowsSpeech } from "./speech-fixture.ts";
import type { CreatorTurn, MasteryEntry, LegacyCourse } from "../../src/core/dsh-workspace.ts";
import { buildAnswer, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import { pendingQuestionOf } from "../../src/core/native-messages.ts";

async function until(condition: () => Promise<boolean>, message: string, n = 160) {
	for (let i = 0; i < n; i++) { if (await condition()) return; await wait(150); }
	assert.fail(message);
}
const quiz = { question: "曲线 y = x² 在 x = 2 处的切线斜率是多少？", explanation: "导函数为 2x，代入 2 得到 4。",
	options: JSON.stringify([{ value: "four", label: "斜率是 4" }, { value: "two", label: "斜率是 2" }]), correctAnswer: "four" };

test("packaged automatic notes · one file, one session and usage history across restart", { timeout: 120000 }, async t => {
	const updates: string[] = [];
	let teacher = 0;
	const fixture = await tutorFixture(t, n => {
		const { messages } = fixture.requests[n - 1]!;
		if (!JSON.stringify(messages).includes("持续维护同一份课堂笔记")) {
			teacher++;
			if (teacher === 2 || teacher === 3) return { name: "probe", input: quiz, text: "本次讲解 " + teacher };
			if (teacher === 6) return { name: "mark_lesson_complete", input: {} };
			return "本次讲解 " + teacher;
		}
		// DSH may append a separate system reminder with role=user.
		const delta = messages.findLast(m => (m as { role: string }).role === "user" && JSON.stringify(m).includes("本课记录："));
		assert.ok(delta);
		updates.push(JSON.stringify(delta));
		return "## 新要点 " + updates.length + "\n\n助教记录 " + updates.length;
	});
	const { api, workspace, base, headers, restart, data, select } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "数学");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const provider = "auto-notes";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "Fixture", baseURL: fixture.endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id: course } = await (await api("/api/chats", { title: "笔记测试" })).json();
	await workspace({ action: "course", course, permission: "workspace-write", notes: true });
	const turn = async (input: unknown, n: number) => {
		const response = await api("/api/chat", { chatId: course, input });
		await response.text();
		assert.match(await (await api("/api/chats/" + course + "/stream")).text(), /\[DONE\]/);
		await until(async () => (await workspace()).tasks.filter(j => j.status === "completed" && j.kind === "notes").length === n,
			"expected automatic update " + n);
		assert.equal((await workspace()).tasks.length, n, "ordinary teaching must not even enqueue a note");
	};
	const answer = async (value: string) => {
		const pending = pendingQuestionOf(JSON.parse(await readFile(resolve(data, "chats", course + ".json"), "utf8")).messages);
		assert.ok(pending);
		const { toolCallId, messageId, contentIndex, tool } = pending;
		const { options, optionOrder } = questionDisplayOptions(JSON.parse(quiz.options), "quiz", false, toolCallId);
		const result = buildAnswer({ id: toolCallId, question: quiz.question, kind: "quiz", mode: "single-select", options, optionOrder,
			correctIndices: resolveCorrect(quiz.correctAnswer, options).indices, explanation: quiz.explanation, createdAt: new Date().toISOString(),
		}, { values: [value], confidence: 70 }, tool);
		return { type: "answer", toolCallId, answer: result, occurrence: { messageId, contentIndex, toolCallId, toolName: tool } };
	};
	await turn({ type: "text", text: "请讲解知识点 1" }, 1);
	const task = (await workspace()).tasks[0]!;
	const initial = resolve(folder, task.file!);
	await writeFile(initial, (await readFile(initial, "utf8")) + "\n这是手写笔记，不要删。\n");
	await turn({ type: "text", text: "请讲解知识点 2" }, 1);
	await turn(await answer("four"), 1);
	await turn(await answer("two"), 2);
	assert.match(updates[1]!, /本次讲解 2.*正确.*错误/);
	await api("/api/chats/" + course, { title: "改名后的课堂" }, "PUT");
	const path = resolve(folder, "DSHLearn/改名后的课堂/课堂笔记.md");
	await until(async () => existsSync(path) && !existsSync(initial), "Expected the managed folder to follow the course title");
	await restart();
	await turn({ type: "text", text: "再举例" }, 2);
	await turn({ type: "text", text: "这节课结束了，请小结。" }, 3);
	assert.match(updates[2]!, /结课整理.*再举例/);
	assert.equal(teacher, 7);
	assert.ok(fixture.requests.some(r => r.tools.some(x => x.function.name === "mark_lesson_complete")));
	const { tasks } = await workspace();
	assert.equal(tasks.length, 3);
	assert.equal(new Set(tasks.map(job => job.file)).size, 1);
	const journal = await Promise.all(tasks.map(async job => JSON.parse(await readFile(resolve(data, "dsh-learn/tasks", job.id + ".json"), "utf8"))));
	assert.equal(new Set(journal.map(j => j.session)).size, 1);
	assert.equal(journal.filter(j => j.generatedSection).length, 1);
	assert.equal(updates.length, 3);
	for (const text of updates.slice(1)) assert.doesNotMatch(text, /上次的助教段落|这是手写笔记|助教记录 1|请讲解知识点 1/);
	assert.match(await readFile(path, "utf8"), /新要点 1[\s\S]*新要点 2[\s\S]*新要点 3[\s\S]*这是手写笔记/);
	assert.equal(fixture.requests.length, 10);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1150, height: 820 } });
	try {
		const page = await browser.newPage();
		await page.setRequestInterception(true);
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			void req.continue({ headers: { ...req.headers(), ...headers } });
		});
		await page.goto(base + "/chat/" + course);
		await waitForCourseSpace(page, space.root);
		await page.waitForSelector('[data-testid="phase-chip"][data-phase="closed"]', { timeout: 10000 });
		await page.locator("[data-testid=dsh-tasks]").click();
		await page.waitForSelector("[data-testid=dsh-note-total]");
		assert.ok(await page.evaluate(() => document.body.innerText.includes("练习和错题复测只在借助提示完成")));
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "notes-checkpoints.png") });
		assert.equal((await page.$$("[data-testid=dsh-task]")).length, 1);
		assert.match(await page.$eval("[data-testid=dsh-task]", el => el.textContent!), /新要点 3/);
		const reports = () => page.$$eval("[data-testid=dsh-task-report]", items => items.map(el => el.textContent));
		assert.deepEqual(await reports(), ["摘要待随本课消息发送"]);
		assert.ok(!await page.evaluate(() => document.body.innerText.includes("助教摘要已随本课消息发送")));
		assert.match(await page.$eval("[data-testid=dsh-note-total]", el => el.textContent!), /3.*123 Token/);
		await page.locator("[data-testid=dsh-wrap-up-notes]").click();
		await page.waitForFunction(() => document.body.innerText.includes("课堂笔记已是最新版本"));
		assert.equal((await workspace()).tasks.length, 3);
		await page.click("[data-testid=dsh-task] > .ds-job-head");
		await page.waitForSelector("[data-testid=dsh-note-call]");
		assert.deepEqual(await reports(), ["摘要待随本课消息发送", "摘要已随本课消息发送", "摘要已随本课消息发送"]);
		assert.equal((await page.$$("[data-testid=dsh-task-output]")).length, 1);
		assert.equal((await page.$$("[data-testid=dsh-note-update]")).length, 3);
		assert.match(await page.$eval("[data-testid=dsh-note-call]", el => el.textContent!), /32.*9.*(缓存未上报|Cache not reported)/);
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "notes-history.png") });
		const { createdFolderId } = await (await api("/api/graph/sources", { action: "create-folder", parentId: null, name: "数学课" })).json();
		await api("/api/graph/sources", { action: "move", kind: "source", id: course, parentId: createdFolderId });
		assert.ok(existsSync(path), "organizing the sidebar must not relocate files");
		// Simulate an existing pre-upgrade title change without publishing a new rename event.
		await page.goto("about:blank");
		const file = resolve(data, "chats", course + ".json");
		const lesson = JSON.parse(await readFile(file, "utf8"));
		await writeFile(file, JSON.stringify({ ...lesson, title: "微积分入门" }));
		await restart();
		await page.goto(base + "/chat/" + course);
		await waitForCourseSpace(page, space.root);
		await page.locator("[data-testid=settings-entry]").click();
		await page.locator("[data-testid=settings-nav-flavor]").click();
		await page.locator("[data-testid=dsh-preview-folders]").click();
		await page.waitForSelector("[data-testid=dsh-sync-folder]");
		assert.match(await page.$eval("[data-testid=dsh-folder-change]", el => el.textContent!), /改名后的课堂.*微积分入门/);
		assert.ok(existsSync(path), "preview is read-only");
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "preview-folders.png") });
		await page.locator("[data-testid=dsh-sync-folder]").click();
		await until(async () => (await workspace()).tasks.every(t => t.file === "DSHLearn/微积分入门/课堂笔记.md"), "tasks were not updated");
		assert.match(await readFile(resolve(folder, "DSHLearn/微积分入门/课堂笔记.md"), "utf8"), /这是手写笔记/);
		assert.ok(!existsSync(path));
		assert.equal(fixture.requests.length, 10);
	} finally { await browser.close(); }
});

test("packaged classroom · ask the current teacher twice, resume a draft, skip silently, filter the answers", { timeout: 130000 }, async t => {
	const fixture = await tutorFixture(t, n => {
		if (n === 1) return { name: "probe", input: quiz, text: "试试这道关于切线斜率的题。" };
		if (n === 2) return "提示一：先考虑函数的变化率。";
		if (n === 3) return "提示二：求出导函数后再代入横坐标。";
		if (n === 4) return { name: "probe", input: { ...quiz, question: "再试一次，2x 在 x = 2 处等于多少？" }, text: "答对了，请继续。" };
		return "收到，先聊别的。";
	});
	const { api, base, headers, workspace, select, data, send, workspacePath } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "微积分");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const provider = "local-teacher";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "本机课堂", baseURL: fixture.endpoint,
		api: "openai-completions", revision, models: ["tutor"], vision: false, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "导数基础" })).json();
	const post = async (text: string) => {
		await (await api("/api/chat", { chatId: id, input: { type: "text", text } })).text();
		assert.match(await (await api("/api/chats/" + id + "/stream")).text(), /\[DONE\]/);
	};
	await post("请先出一道题。");
	const record = async () => JSON.parse(await readFile(resolve(data, "chats", id + ".json"), "utf8")) as import("../../src/core/contracts.ts").ChatRecord;
	const original = await record();
	const owner = original.messages.at(-1)!;
	assert.equal(owner.role, "assistant");
	const stale = { action: "ask-teacher", course: id, messageId: owner.id, toolCallId: "missing", text: "stale" };
	assert.equal((await send(workspacePath, stale)).status, 409);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1270, height: 875 } });
	const page = await browser.newPage();
	const shots = process.env.LH_DSH_SCREENSHOTS;
	const capture = async (name: string) => { if (shots) await page.screenshot({ path: resolve(shots, name + ".png") }); };
	const click = (name: string) => page.locator("[data-testid=" + name + "]").click();
	const draft = '[data-testid=thinking-field] [contenteditable=true]';
	const input = "[data-testid=dsh-teacher-input]";
	const submit = '[data-testid=question-dock] button[type=submit]:enabled';
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(String(error).slice(0, 120)));
	try {
		page.setDefaultTimeout(18000);
		await page.setRequestInterception(true);
		// The first reply can complete between a workspace snapshot and
		// creator-read. Hold just that stale busy flag until the next Enter.
		let asks = 0, staleReads = 0;
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			if (new URL(req.url()).pathname === workspacePath) {
				if (req.method() === "POST" && JSON.parse(req.postData() ?? "{}").action === "ask-teacher") asks++;
				if (req.method() === "GET" && asks === 1) {
					staleReads++;
					return void workspace().then(view => req.respond({ status: 200, contentType: "application/json",
						body: JSON.stringify({ ...view, interludeRunning: [id] }) })).catch(() => req.abort());
				}
			}
			void req.continue({ headers: { ...req.headers(), ...headers } });
		});
		await page.goto(base + "/chat/" + id);
		await waitForCourseSpace(page, space.root);
		await page.waitForSelector(draft, { visible: true });
		await page.$$eval("[data-question-options] [data-kbdrow]", rows => (rows.find(r => r.textContent?.includes("斜率是 4")) as HTMLElement).click());
		await page.click(draft);
		await page.keyboard.type("我的未提交草稿");
		await page.waitForSelector(submit);
		const order = await page.$eval("[data-question-options]", el => el.textContent);
		await click("dsh-ask-teacher");
		for (const [i, text] of ["请给我一个提示。", "然后怎么用这个提示？"].entries()) {
			await page.locator(input).fill(text);
			if (i === 1) {
				assert.ok(staleReads > 0);
				assert.equal(await page.$eval("[data-testid=dsh-teacher-send]", el => (el as HTMLButtonElement).disabled), false);
			}
			await page.keyboard.press("Enter");
			await page.waitForFunction(n => document.querySelectorAll('[data-testid=dsh-interlude][data-status=completed]').length === n, {}, i + 1);
			assert.equal(await page.$eval(input, el => (el as HTMLTextAreaElement).value), "");
		}
		assert.equal(fixture.requests.length, 3);
		assert.match(JSON.stringify(fixture.requests[2]!.messages), /给我一个提示.*提示一.*怎么用这个提示/);
		// The teaching instructions discuss dismissed items. Check for the actual
		// quiz field, including when a JSON grade is embedded in a text block.
		assert.doesNotMatch(JSON.stringify(fixture.requests[2]!.messages), /我的未提交草稿|optionOrder|"dismissed\\?"\s*:/);
		const discussed = await record();
		assert.deepEqual(discussed.messages, original.messages);
		assert.equal(discussed.turns?.length, 3);
		assert.equal(new Set(discussed.turns?.map(turn => turn.id)).size, 3);
		assert.deepEqual(discussed.turns?.map(turn => turn.messageId), [owner.id, owner.id, owner.id]);
		assert.equal((await workspace()).tasks.length, 0);
		await capture("teacher-follow-up");
		await page.locator(input).fill("暂存的追问");
		await page.keyboard.press("Escape");
		await page.waitForSelector(input, { hidden: true });
		assert.ok(!await page.$("[data-testid=abort-turn-dialog]"));
		await click("dsh-ask-teacher");
		await page.waitForSelector(input);
		assert.equal(await page.$eval(input, el => (el as HTMLTextAreaElement).value), "暂存的追问");
		await click("dsh-resume-question");
		assert.equal(await page.$eval("[data-question-options]", el => el.textContent), order);
		assert.equal(await page.$eval(draft, el => el.textContent), "我的未提交草稿");
		await page.locator(submit).click();
		await page.waitForFunction(() => document.body.innerText.includes("再试一次"));
		assert.match(JSON.stringify(fixture.requests[3]!.messages), /提示二.*我的未提交草稿/);
		assert.ok(fixture.requests[3]!.tools.some(x => x.function.name === "probe"));
		await page.setViewport({ width: 690, height: 760 });
		await page.waitForSelector("[data-testid=dsh-skip-question]:enabled", { visible: true });
		await click("dsh-skip-question");
		await click("abort-turn-cancel");
		await click("dsh-skip-question");
		await page.waitForSelector("[data-testid=abort-turn-dialog]");
		assert.match(await page.$eval("[data-testid=abort-turn-line]", el => el.textContent!), /不会记错/);
		await capture("skip-question");
		await click("abort-turn-confirm");
		await until(async () => (await record()).messages.filter(m => m.role === "toolResult").length === 2, "skip missing");
		const grades = (await record()).messages.flatMap(m => m.role === "toolResult" ? [m.details as { correct?: boolean; dismissed?: boolean }] : []);
		assert.equal(grades[0]?.correct, true);
		assert.equal(grades[1]?.dismissed, true);
		assert.equal(grades[1]?.correct, undefined);
		assert.equal(fixture.requests.length, 4);
		await post("先聊别的。");
		assert.match(JSON.stringify(fixture.requests[4]!.messages), /"dismissed\\?"\s*:\s*true.*先聊别的/);
		const { createdFolderId } = await (await api("/api/graph/sources", { action: "create-folder", parentId: null, name: "导数" })).json();
		await api("/api/graph/sources", { action: "move", kind: "source", id, parentId: createdFolderId });
		const graph = await (await api("/api/graph?space=" + space.id)).json();
		assert.equal(graph.courseTopics["course/" + id + "/quiz"].length, 1);
		await page.setViewport({ width: 1270, height: 875 });
		await page.goto(base + "/");
		await page.locator(".ds-scope .ds-picker").click();
		await page.locator('button[role=menuitemradio][value="' + space.id + '"]').click();
		await click("graph-folder-filter");
		await page.locator("[data-testid=graph-folder-option-" + createdFolderId + "] input").click();
		await page.waitForSelector("[data-testid=graph-folder-filter-name]");
		assert.equal(await page.$eval("[data-testid=graph-folder-filter-name]", el => el.textContent), "导数");
		await capture("graph-subset");
		assert.deepEqual(errors, []);
	} catch (error) { await capture("question-check-failed"); throw error; }
	finally { await browser.close(); }
});

test("packaged default confidence · drag in Preferences, restore a draft and start another quiz", { timeout: 120000 }, async t => {
	const fixture = await tutorFixture(t, n => ({ name: "probe", input: { ...quiz, question: "第 " + n + " 题。" + quiz.question },
		text: n === 1 ? "从第一题开始。" : "换一道题。" }));
	const { api, base, headers, workspace, send, workspacePath, select, data, restart } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "把握度");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "confidence-test";
	await api("/api/dsh-providers", { action: "add", provider, name: "Fixture", baseURL: fixture.endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "导数练习" })).json();
	for (const invalid of [65, "70", -1, null]) {
		assert.equal((await send(workspacePath, { action: "flavor", defaultConfidence: invalid })).status, 400);
	}
	assert.equal((await workspace()).flavor.defaultConfidence, undefined);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1270, height: 890 } });
	const page = await browser.newPage();
	const failures: string[] = [];
	page.on("pageerror", e => failures.push(String(e).slice(0, 110)));
	const pref = "[data-testid=dsh-default-confidence] [data-testid=confidence-slider]";
	const dock = "[data-testid=question-dock] [data-testid=confidence-slider]";
	const level = (selector: string, value: number) => page.waitForFunction((css, n) =>
		document.querySelector<HTMLInputElement>(css)?.valueAsNumber === n, {}, selector, value);
	const stored = (n: number) => until(async () => (await workspace()).flavor.defaultConfidence === n, "confidence not saved " + n);
	try {
		page.setDefaultTimeout(15000);
		await page.setRequestInterception(true);
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			void req.continue({ headers: { ...req.headers(), ...headers } }).catch(() => {});
		});
		await page.goto(base + "/chat/" + id);
		await waitForCourseSpace(page, space.root);
		await page.locator("[data-testid=settings-entry]").click();
		await page.locator("[data-testid=settings-nav-flavor]").click();
		await level(pref, 50);
		await page.focus(pref);
		await page.keyboard.press("Home");
		await level(pref, 0); await stored(0);
		await page.keyboard.press("ArrowRight");
		await level(pref, 30);
		const box = await page.$eval(pref, el => el.getBoundingClientRect().toJSON());
		const at = (fraction: number) => box.left + 8 + (box.width - 16) * fraction;
		await page.mouse.move(at(.3), box.top + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(at(.9), box.top + box.height / 2, { steps: 14 });
		await page.mouse.move(at(.7), box.top + box.height / 2, { steps: 4 });
		await page.mouse.up();
		await level(pref, 70); await stored(70);
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "default-confidence.png") });
		await page.goto("about:blank");
		await restart();
		await stored(70);
		await (await api("/api/chat", { chatId: id, input: { type: "text", text: "来一道题。" } })).text();
		await (await api("/api/chats/" + id + "/stream")).text();
		await page.goto(base + "/chat/" + id);
		await level(dock, 70);
		await page.$$eval("[data-question-options] [data-kbdrow]", rows =>
			(rows.find(r => r.textContent?.includes("斜率是 4")) as HTMLElement).click());
		await page.keyboard.press("ArrowRight");
		await level(dock, 90);
		await page.reload();
		await waitForCourseSpace(page, space.root);
		await level(dock, 90);
		await page.locator("[data-testid=question-dock] button[type=submit]:enabled").click();
		await page.waitForFunction(() => document.querySelector("[data-testid=question-dock]")?.textContent?.includes("第 2 题"));
		await level(dock, 70);
		const record = JSON.parse(await readFile(resolve(data, "chats", id + ".json"), "utf8"));
		assert.equal(record.messages.find((m: { role: string }) => m.role === "toolResult")?.details.confidence, 90);
		assert.equal(fixture.requests.length, 2);
		assert.deepEqual(failures, []);
	} finally { await browser.close(); }
});

test("packaged course switching · last click wins, history loads progressively and drafts stay local", { timeout: 90000 }, async t => {
	const fixture = await tutorFixture(t, () => "unused");
	const { api, base, data, headers, select } = await desktopFixture(t, fixture);
	await api("/api/settings/appearance", { proseFontSize: 18, classroom: { readingLineHeight: 1.35 } }, "PUT");
	const folder = resolve(fixture.home, "代数");
	await mkdir(folder);
	const root = await realpath(folder);
	await select(root);
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "classroom";
	await api("/api/dsh-providers", { action: "add", provider, name: "本机课堂", baseURL: fixture.endpoint,
		api: "openai-completions", revision, models: ["tutor"], vision: false, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const create = async (title: string): Promise<string> => (await (await api("/api/chats", { title })).json()).id;
	for (let i = 1; i <= 120; i++) await create("代数练习 " + i);
	const long = await create("矩阵乘法与线性变换");
	const slow = await create("二次函数的图像与性质");
	const start = await create("等差数列与通项公式");
	const path = resolve(data, "chats", long + ".json");
	const course = JSON.parse(await readFile(path, "utf8"));
	for (let i = 1; i <= 45; i++) {
		const timestamp = Date.now() - (46 - i) * 1000;
		course.messages.push({ id: "u" + i, role: "user", content: "请讲例题 " + i, timestamp, dshInput: true },
			{ id: "a" + i, role: "assistant", timestamp: timestamp + 1, api: "dsh", provider, model: "tutor", stopReason: "stop",
				content: [{ type: "thinking", thinking: "比较两个矩阵的维度。".repeat(200) },
					{ type: "text", text: "### 例题 " + i + "\n\n**两步计算**\n\n- 取第一行\n- 取第二列\n\n" +
						(i === 1 ? "首条定位词" : "计算对应元素的乘积之和。") }],
				usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
	}
	await writeFile(path, JSON.stringify(course));
	// A single tall turn also needs to open at its end. It never gets a
	// subsequent history prepend that could happen to fix its position.
	const shortPath = resolve(data, "chats", slow + ".json");
	const short = JSON.parse(await readFile(shortPath, "utf8"));
	short.messages = [{ ...course.messages[0], content: "短课开头" }, { ...course.messages[1], stopReason: "toolUse",
		content: [{ type: "text", text: "观察开口方向和对称轴。\n\n".repeat(50) + "短课结尾" },
			{ type: "toolCall", id: "quadratic", name: "recall", arguments: {
				question: "这些抛物线的对称轴是什么？", correctAnswer: "x = 0",
				details: ["~~~python", ...Array.from({ length: 12 }, (_, i) => "print(x ** 2 + " + i + ")"), "~~~"].join("\n"),
			} }] }];
	await writeFile(shortPath, JSON.stringify(short));
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", args: ["--force-device-scale-factor=1.5"],
		defaultViewport: { width: 1280, height: 820, deviceScaleFactor: 1.5 } });
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(String(e).slice(0, 120)));
	page.setDefaultTimeout(15000);
	const gate = Promise.withResolvers<void>();
	const row = (id: string) => '[data-session-id="' + id + '"]';
	const input = '[data-testid=composer] [contenteditable=true]';
	// Measure from the browser event, not from the end of Puppeteer's click.
	// The selected class must survive to a rendering frame (hover alone does not count).
	const clickCourse = async (id: string, blocked = false) => {
		await page.evaluate(({ selector, blocked, input, ready, token }) => {
			delete document.body.dataset.switchTiming;
			let pressed: number | undefined;
			document.addEventListener("pointerdown", event => {
				if (event.target instanceof Element && event.target.closest(selector)) pressed = event.timeStamp;
			}, { once: true, capture: true });
			document.addEventListener("click", async event => {
				if (!(event.target instanceof Element) || !event.target.closest(selector)) return;
				const start = event.timeStamp;
				const dispatch = performance.now() - start;
				const previousRows = document.querySelectorAll("[data-testid=user-message]").length;
				let selection: number | undefined;
				while (performance.now() - start < 15000) {
					await new Promise<number>(resolve => requestAnimationFrame(resolve));
					const target = document.querySelector(selector);
					const current = target?.getAttribute("aria-current") === "page";
					if (selection === undefined && (current || target?.getAttribute("data-opening") === "true") &&
						target?.classList.contains("bg-accent") && target.checkVisibility()) selection = performance.now() - start;
					if (selection !== undefined && (blocked || (current && document.querySelector(ready) &&
						(token ? document.querySelector("[data-session-find-root]")?.textContent?.includes(token) :
							document.querySelector(input)?.textContent === "还没有发出的提问")))) {
						document.body.dataset.switchTiming = JSON.stringify({ previousRows, dispatch, selection,
							fromPress: pressed === undefined ? null : start - pressed + selection,
							content: blocked ? null : performance.now() - start });
						break;
					}
				}
			}, { once: true, capture: true });
		}, { selector: row(id), blocked, input, ready: id === slow ? "[data-testid=question-dock]" : input,
			token: id === long ? "请讲例题 45" : id === slow ? "短课结尾" : "" });
		await page.click(row(id));
		await page.waitForSelector("body[data-switch-timing]");
		const timing: { previousRows: number; dispatch: number; selection: number; fromPress: number | null; content: number | null } =
			await page.evaluate(() => JSON.parse(document.body.dataset.switchTiming!));
		const lesson = blocked ? "blocked" : id === long ? "long" : id === slow ? "short" : "draft";
		assert.notEqual(timing.fromPress, null, "Expected a pointer press on the requested course");
		t.diagnostic(`${lesson} from ${timing.previousRows} rows (ms): dispatch ${timing.dispatch.toFixed(1)}, ` +
			`click→selected ${timing.selection.toFixed(1)}, press→selected ${timing.fromPress?.toFixed(1)}, ` +
			`content ${timing.content?.toFixed(1) ?? "blocked"}`);
		return timing.selection;
	};
	const selections: number[] = [];
	// A constant bottom gap can still hide a one-pixel jump in the text on
	// every prepend. Track the same reply through the last batch as well.
	const openAtEnd = async (id: string, text: string) => {
		await page.evaluate(({ token, turns }) => {
			delete document.body.dataset.openingFrames;
			const watch = new MutationObserver(async () => {
				const view = document.querySelector('[role="log"]')?.firstElementChild;
				if (!view?.querySelector("[data-session-find-root]")?.textContent?.includes(token)) return;
				watch.disconnect();
				const frames: { gap: number; end: number }[] = [];
				const tail = view.querySelector("[data-session-find-root]")!.lastElementChild!;
				let settled = 0;
				while (settled < 3) {
					await new Promise<number>(resolve => requestAnimationFrame(resolve));
					frames.push({ gap: view.scrollHeight - view.clientHeight - view.scrollTop, end: tail.getBoundingClientRect().top });
					if (view.querySelectorAll("[data-testid=user-message]").length === turns) settled++;
				}
				document.body.dataset.openingFrames = JSON.stringify(frames);
			});
			watch.observe(document.body, { subtree: true, childList: true });
		}, { token: text, turns: id === long ? 45 : 1 });
		selections.push(await clickCourse(id));
		await page.waitForSelector(row(id) + '[aria-current="page"]');
		await page.waitForSelector("body[data-opening-frames]");
		const frames: { gap: number; end: number }[] = await page.evaluate(() => JSON.parse(document.body.dataset.openingFrames!));
		for (const { gap, end } of frames) {
			assert.ok(gap < 5, "Opened " + gap + "px above the latest reply");
			assert.ok(Math.abs(end - frames[0]!.end) < 0.05, "Latest reply moved by " + (end - frames[0]!.end) + "px on entry");
		}
	};
	const shot = async (name: string) => {
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, name + ".png") });
	};
	try {
		await page.setRequestInterception(true);
		page.on("request", async req => {
			const url = new URL(req.url());
			if (url.origin !== base) return void req.abort();
			if (url.pathname === "/chat/" + slow) await gate.promise;
			await req.continue({ headers: { ...req.headers(), ...headers } }).catch(() => {});
		});
		await page.goto(base + "/chat/" + start);
		// Loading the workspace can shift the list below the pointer. Wait
		// for its actual root before testing the right edge and dragging.
		await waitForCourseSpace(page, root);
		await page.waitForSelector(row(long));
		await page.click(input);
		await page.keyboard.sendCharacter("还没有发出的提问");
		await page.hover(row(start));
		const thumb = '[data-testid="session-list"] + [data-testid="overlay-scroll-thumb"]';
		const waitForThumb = (visible: boolean) => page.waitForFunction((selector, show) => {
			const bar = document.querySelector(selector);
			return !!bar && bar.getAttribute("data-visible") === String(show) && getComputedStyle(bar).opacity === (show ? "1" : "0");
		}, {}, thumb, visible);
		await waitForThumb(false);
		const box = await page.$eval("[data-testid=session-list]", el => el.getBoundingClientRect().toJSON());
		await page.mouse.move(box.right - 4, box.top + box.height / 2);
		await waitForThumb(true);
		await shot("course-list-scroll");
		const handle = await page.$eval(thumb, el => el.getBoundingClientRect().toJSON());
		const x = handle.left + handle.width / 2;
		const y = handle.top + handle.height / 3;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x, y + 76, { steps: 5 });
		await page.mouse.up();
		assert.ok(await page.$eval("[data-testid=session-list]", el => el.scrollTop > 0));
		await page.$eval("[data-testid=session-list]", el => { el.scrollTop = 0; });
		selections.push(await clickCourse(slow, true));
		await page.waitForSelector(row(slow) + '[data-opening="true"]');
		await page.evaluate(() => {
			const watch = new MutationObserver(() => {
				if (!document.querySelector("[data-session-find-root]")?.textContent?.includes("请讲例题 45")) return;
				watch.disconnect();
				document.body.dataset.firstBatch = String(document.querySelectorAll("[data-testid=user-message]").length);
			});
			watch.observe(document.body, { subtree: true, childList: true });
		});
		await openAtEnd(long, "请讲例题 45");
		gate.resolve();
		await page.waitForSelector("body[data-first-batch]");
		const initial = await page.evaluate(() => Number(document.body.dataset.firstBatch));
		assert.ok(initial > 0 && initial < 45);
		await page.waitForFunction(() => document.querySelectorAll("[data-testid=user-message]").length === 45);
		assert.equal(new URL(page.url()).pathname, "/chat/" + long);
		assert.equal(await page.$eval(input, el => el.textContent?.trim()), "");
		assert.ok(!await page.$("[data-session-id][data-opening]"));
		const waitAtBottom = () => page.waitForFunction(() => {
			const viewport = document.querySelector('[role="log"]')?.firstElementChild;
			return !!viewport && document.querySelectorAll("[data-testid=user-message]").length === 45 &&
				viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 5;
		});
		await waitAtBottom();
		const anchoring = () => page.$eval('[role="log"] > div', el => getComputedStyle(el).overflowAnchor);
		assert.equal(await anchoring(), "none", "Only the transcript should follow the bottom during history loading");
		await waitForThumb(false);
		await shot("course-list");
		await page.evaluate(() => window.dispatchEvent(new CustomEvent("lh:kbd-find")));
		await page.locator("[data-testid=session-find] input").fill("首条定位词");
		await page.waitForFunction(() => document.querySelector("[data-testid=session-find-count]")?.textContent === "1/1");
		await page.keyboard.press("Escape");
		await openAtEnd(slow, "短课结尾");
		await page.waitForSelector('[data-testid="question-dock"] [data-streamdown="code-block"]', { visible: true });
		await openAtEnd(long, "请讲例题 45");
		await waitAtBottom();
		// Exercise both a small gesture inside the library's near-bottom
		// zone and a longer scroll during progressive mounting.
		for (const distance of [50, 250]) {
			selections.push(await clickCourse(start));
			await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent === text, {}, input, "还没有发出的提问");
			assert.equal(new URL(page.url()).pathname, "/chat/" + start);
			assert.ok(!await page.$("[data-testid=user-message]"));
			await page.evaluate(pixels => {
				delete document.body.dataset.readingTop;
				delete document.body.dataset.readingAnchor;
				const watch = new MutationObserver(() => {
					const view = document.querySelector('[role="log"]')?.firstElementChild;
					const rows = document.querySelectorAll("[data-testid=user-message]");
					if (!view || rows.length < 10 || rows.length >= 45 || view.scrollTop < 300 ||
						view.scrollHeight - view.clientHeight - view.scrollTop > 5) return;
					watch.disconnect();
					view.dispatchEvent(new WheelEvent("wheel", { deltaY: -pixels, bubbles: true }));
					view.scrollTop -= pixels;
					document.body.dataset.readingTop = String(rows[rows.length - 1]!.getBoundingClientRect().top);
					document.body.dataset.readingAnchor = getComputedStyle(view).overflowAnchor;
				});
				watch.observe(document.body, { subtree: true, childList: true });
			}, distance);
			selections.push(await clickCourse(long));
			await page.waitForFunction(() => document.querySelectorAll("[data-testid=user-message]").length === 45);
			const drift = await page.$$eval("[data-testid=user-message]", rows =>
				Math.abs(rows[rows.length - 1]!.getBoundingClientRect().top - Number(document.body.dataset.readingTop)));
			assert.ok(drift < 5, "Reading position moved by " + drift + "px");
			assert.equal(await page.evaluate(() => document.body.dataset.readingAnchor), "auto",
				"The first upward wheel must restore anchoring before estimated heights settle");
			assert.equal(await anchoring(), "auto", "Native scroll anchoring should resume while reading history");
			if (distance === 50) {
				await page.hover('[role="log"] > div');
				await page.mouse.wheel({ deltaY: 400 });
				await waitAtBottom();
				await page.waitForFunction(() => {
					const view = document.querySelector('[role="log"] > div');
					return view && getComputedStyle(view).overflowAnchor === "none";
				});
			}
		}
		// Leave while the old lesson is still prepending history, then return.
		selections.push(await clickCourse(start));
		selections.push(await clickCourse(long));
		selections.push(await clickCourse(slow));
		assert.equal(new URL(page.url()).pathname, "/chat/" + slow);
		selections.push(await clickCourse(long));
		await page.reload();
		await waitAtBottom();
		assert.ok(Math.max(...selections) <= 100, `Selection took ${Math.max(...selections)} ms (budget: 100 ms)`);
		assert.deepEqual(errors, []);
		assert.equal(fixture.requests.length, 0);
	} catch (error) { await shot("course-switch-failed"); throw error; }
	finally { gate.resolve(); await browser.close(); }
});

test("packaged course switching · delayed code editors keep the last line in place and release it to readers", { timeout: 90000 }, async t => {
	const fixture = await tutorFixture(t, () => "unused");
	const profile = "LearnHarness DSH Main/data";
	const dist = resolve(fixture.home, profile, "plugins/late-code/dist");
	await mkdir(dist, { recursive: true });
	await writeFile(resolve(fixture.home, profile, "plugins-state.json"),
		JSON.stringify({ version: 1, communityEnabled: true, enabled: { "late-code": true } }));
	await writeFile(resolve(dist, "manifest.json"), JSON.stringify({
		apiVersion: 1, id: "late-code", name: "Delayed editor", version: "1.0.0", minAppVersion: "0.9.1", main: "main.js",
	}));
	// Simulate an editor with its own asynchronous root. The wrapper exists
	// immediately, but its first layout and later remeasurements are independent.
	await writeFile(resolve(dist, "main.js"), `export function activate(ctx) {
		return ctx.registerCodeBlock({ language: "python", mount(host) {
			const shell = document.createElement("div");
			shell.className = "editor-shell";
			shell.attachShadow({ mode: "open" });
			host.append(shell);
		} });
	}`);
	const { api, base, data, headers, select } = await desktopFixture(t, fixture, profile);
	const folder = resolve(fixture.home, "Python");
	await mkdir(folder);
	const root = await realpath(folder);
	await select(root);
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "classroom";
	await api("/api/dsh-providers", { action: "add", provider, name: "本机课堂", baseURL: fixture.endpoint,
		api: "openai-completions", revision, models: ["tutor"], vision: false, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "Python 代码课" })).json();
	const { id: start } = await (await api("/api/chats", { title: "短课" })).json();
	const path = resolve(data, "chats", id + ".json");
	const course = JSON.parse(await readFile(path, "utf8"));
	for (let i = 1; i <= 24; i++) {
		const timestamp = Date.now() - (25 - i) * 2000;
		const code = "~~~python\nprint(" + i + ")\n~~~";
		const text = code + "\n\n" + "先预测输出，再运行示例。\n\n".repeat(28) +
			(i === 24 ? "~~~python\nprint('last')\n~~~\n\n最后一行" : "第 " + i + " 组");
		course.messages.push({ id: "u" + i, role: "user", content: "讲例题 " + i, timestamp, dshInput: true },
			{ id: "a" + i, role: "assistant", timestamp: timestamp + 1, api: "dsh", provider, model: "tutor", stopReason: "stop",
				content: [{ type: "text", text }], usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
	}
	await writeFile(path, JSON.stringify(course));
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", args: ["--force-device-scale-factor=1.5"],
		defaultViewport: { width: 1280, height: 780, deviceScaleFactor: 1.5 } });
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(String(error).slice(0, 120)));
	page.setDefaultTimeout(15000);
	try {
		await page.setRequestInterception(true);
		page.on("request", async req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			await req.continue({ headers: { ...req.headers(), ...headers } }).catch(() => {});
		});
		await page.goto(base + "/chat/" + start);
		await waitForCourseSpace(page, root);
		const open = async (session: string) => {
			const row = '[data-session-id="' + session + '"]';
			await page.waitForSelector(row);
			await page.$eval(row, element => (element as HTMLElement).click());
			await page.waitForSelector(row + '[aria-current="page"]');
		};
		await open(id);
		const tail = "[data-session-find-root] > :last-child";
		await page.waitForFunction(selector => document.querySelectorAll("[data-testid=user-message]").length === 24 &&
			document.querySelectorAll(selector + " .editor-shell").length === 2, {}, tail);
		const earlier = await page.$("[data-session-find-root] [data-older-transcript-row][data-restored-transcript-row]");
		assert.ok(earlier);
		assert.equal(await earlier.$(".editor-shell"), null, "Distant editors can wait for the reader");
		const result = await page.$eval(tail, async lesson => {
			const view = lesson.closest('[role="log"]')!.firstElementChild!;
			const marker = Array.from(lesson.querySelectorAll("p")).find(node => node.textContent === "最后一行")!;
			const shells = Array.from(lesson.querySelectorAll(".editor-shell"));
			const preview = Array.from(lesson.querySelectorAll("pre")).some(pre => pre.offsetHeight && pre.textContent?.includes("print('last')"));
			const original = marker.getBoundingClientRect().top;
			const frames: { gap: number; drift: number; reader: boolean }[] = [];
			let target = original;
			for (const [index, height] of [176, 318, 224, 377, 147, 321, 201, 249, 140, 236].entries()) {
				// Explicitly move up inside the near-bottom threshold. Remeasure
				// the block above the viewport without moving the reading line.
				const reader = index >= 7;
				if (index === 7) {
					view.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -50 }));
					view.scrollTop -= 50;
					target = marker.getBoundingClientRect().top;
				}
				await new Promise(resolve => setTimeout(resolve, 440));
				const shell = shells[reader ? 0 : index % 2]!;
				// Sample the actual resizing frame. Waiting until the next RAF
				// would let an asynchronous catch-up hide a visible jump.
				await new Promise<void>(resolve => {
					const observer = new ResizeObserver(() => {
						observer.disconnect();
						frames.push({ reader, gap: view.scrollHeight - view.clientHeight - view.scrollTop,
							drift: Math.abs(marker.getBoundingClientRect().top - target) });
						resolve();
					});
					observer.observe(shell);
					const editor = document.createElement("div");
					editor.style.height = height + "px";
					editor.textContent = "editor";
					shell.shadowRoot!.replaceChildren(editor);
				});
			}
			return { preview, frames, hidden: !Array.from(lesson.querySelectorAll("pre")).some(pre => pre.offsetHeight) };
		});
		t.diagnostic("Largest movement while following / reading (px): " + [false, true].map(reading =>
			Math.max(...result.frames.filter(frame => frame.reader === reading).map(frame => frame.drift)).toFixed(2)).join(" / "));
		for (const { reader, gap, drift } of result.frames) {
			assert.ok(Math.abs(gap - (reader ? 50 : 0)) < 5, "Unexpected bottom gap of " + gap + "px");
			assert.ok(drift < 2, "The reading line moved by " + drift + "px");
		}
		assert.ok(result.preview, "Saved code should be readable before the editor paints");
		assert.ok(result.hidden, "The editor and source preview must not occupy two rows");
		// Visiting an old row starts its editor once. Scrolling offscreen
		// again must not throw away the learner's changes.
		const viewport = '[role="log"] > div';
		const readEarlier = async () => {
			await page.$eval(viewport, el => {
				el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
				el.scrollTop = 0;
			});
			await page.waitForFunction(selector => {
				const view = document.querySelector(selector)!;
				return view.scrollTop < 5 && getComputedStyle(view).overflowAnchor === "auto";
			}, {}, viewport);
		};
		await readEarlier();
		const editor = await earlier.waitForSelector(".editor-shell");
		assert.ok(editor);
		await editor.evaluate(el => {
			const field = document.createElement("textarea");
			field.value = "print(123)";
			el.shadowRoot!.append(field);
		});
		await page.locator('button[aria-label="回到最新消息"], button[aria-label="Scroll to bottom"]').click();
		await page.waitForFunction(selector => {
			const view = document.querySelector(selector)!;
			return view.scrollHeight - view.clientHeight - view.scrollTop < 5 && getComputedStyle(view).overflowAnchor === "none";
		}, {}, viewport);
		await readEarlier();
		assert.equal(await earlier.$eval(".editor-shell", el => el.shadowRoot!.querySelector("textarea")?.value), "print(123)");
		// A reading pause is local to the current visit. Reopening the
		// course always starts at the latest message.
		await open(start);
		await page.waitForFunction(() => !document.querySelector("[data-testid=user-message]"));
		await open(id);
		await page.waitForFunction(selector => {
			const view = document.querySelector(selector)!;
			return view.querySelectorAll("[data-testid=user-message]").length === 24 &&
				view.scrollHeight - view.clientHeight - view.scrollTop < 5;
		}, {}, viewport);
		assert.deepEqual(errors, []);
		assert.equal(fixture.requests.length, 0);
	} finally { await browser.close(); }
});

test("packaged classroom · a single rewrite and a visible low-evidence result after restart", { timeout: 100000 }, async t => {
	const fixture = await tutorFixture(t, n => n <= 2 ? [{
		...quiz, options: [{ value: "two", label: "斜率是 2" }, { value: "four", label: n === 1 ? "斜率是 4，因为导数为 2x" : "斜率是 4，因为代入后得到 4" },
			{ value: "eight", label: "斜率是 8" }],
	}] : "作答已记录");
	const { api, select, workspace, headers, base, restart } = await desktopFixture(t, fixture);
	const root = resolve(fixture.home, "课堂");
	await mkdir(root);
	const space = await select(await realpath(root));
	const provider = "local-quality";
	const initial = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "本机测试模型", baseURL: fixture.endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision: initial.revision, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "斜率" })).json();
	await (await api("/api/chat", { chatId: id, input: { type: "text", text: "测一测导数。" } })).body?.cancel();
	const stream = await (await api("/api/chats/" + id + "/stream")).text();
	assert.match(stream, /\[DONE\]/);
	assert.equal(fixture.requests.length, 2);
	assert.match(JSON.stringify(fixture.requests[1]!.messages), /Rewrite this item once/);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1120, height: 850 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(18000);
		await page.setRequestInterception(true);
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			void req.continue({ headers: { ...req.headers(), ...headers } });
		});
		await page.goto(base + "/chat/" + id);
		const options = "[data-question-options] [data-kbdrow]";
		await page.waitForSelector(options, { visible: true });
		assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /因为导数为|Rewrite this item|仅供参考/);
		await page.$$eval(options, rows => (rows.find(el => el.textContent?.includes("因为代入后")) as HTMLButtonElement).click());
		await page.locator('[data-testid="question-dock"] button[type="submit"]:enabled').click();
		await page.waitForFunction(() => document.body.innerText.includes("作答已记录"));
		assert.equal(fixture.requests.length, 3);
		assert.match(JSON.stringify(fixture.requests[2]!.messages), /weakEvidence.*true/);
		await page.goto("about:blank");
		await restart();
		const evidence = await workspace<MasteryEntry[]>({ action: "mastery", space: space.id });
		assert.deepEqual(evidence.flatMap(e => e.attempts.map(a => [a.correct, a.weakEvidence])), [[true, true]]);
		await page.goto(base + "/chat/" + id);
		// The toolbar itself can be server-rendered before its workspace has
		// hydrated. Wait for this course's root before opening the panel.
		await waitForCourseSpace(page, space.root);
		await page.locator('[data-testid="dsh-tools"]').click();
		await page.waitForSelector(".ds-panel nav button");
		await page.$eval(".ds-panel nav", nav => Array.from(nav.querySelectorAll("button")).find(b => b.textContent === "掌握证据")!.click());
		await page.waitForSelector(".ds-attempt");
		assert.match(await page.$eval(".ds-attempt", el => el.textContent ?? ""), /正确.*自评.*选项有提示，仅供参考/);
		assert.ok(await page.$eval(".ds-attempt", el => el.scrollWidth <= el.clientWidth + 1));
	} finally { await browser.close(); }
});

test("packaged classroom · workspace, quiz, background writer, merge, Creator, restart and retest", { timeout: 240000 }, async t => {
	let notes = 0, teacher = 0, creator = 0;
	const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	async function* note(n: number) {
		yield { content: "## 切线\n\n" };
		await gates[n-1]?.promise;
		yield { content: `课堂要点 ${n}\n\n曲线上这一点的切线斜率等于导数在这里的值。\n\n- 先求导，得到 f′(x) = 2x。\n- 再代入 x = 2，得到切线斜率 4。` };
	}
	const fixture = await tutorFixture(t, n => {
		const request = fixture.requests[n - 1]!;
		const body = JSON.stringify(request.messages);
		const tool = (tool: string) => request.tools.some(item => item.function.name === tool);
		if (body.includes("本课输出目录")) {
			if (body.includes("完整的 Markdown 复习讲义")) return "# 复习讲义\n\n切线练习";
			return { stream: note(++notes) };
		}
		if (tool("write") && body.includes("改网页")) {
			if (++creator % 2) return { name: "write", input: { file_path: "切线.html", content: "<h1>切线示意</h1>" } };
			return "切线.html 已完成";
		}
		if (body.includes("只写一份演示")) return "创造模式测试完成";
		switch (++teacher) {
			case 1: return { name: "probe", input: quiz, text: "从熟悉的斜率开始。" };
			case 2: return { name: "probe", input: { ...quiz, question: "再试一次，2x 在 x = 2 处等于多少？" }, text: "这里要代入导函数。" };
			default: return "复测通过，切线斜率是 4。";
		}
	});
	const { home, requests, endpoint } = fixture;
	const { base, headers, workspacePath, select, api, send, workspace, restart } = await desktopFixture(t, fixture);
	const high = resolve(home, "高数"), other = resolve(home, "机器学习");
	const legacy = resolve(home, "LearnHarness/data/chats");
	await Promise.all([high, other, legacy].map(dir => mkdir(dir, { recursive: true })));
	await writeFile(resolve(legacy,"chat_old.json"), JSON.stringify({ id: "chat_old", title: "旧课", updatedAt: new Date().toISOString(),
		messages: [{ id: "a", role: "user", content: "旧课对话" }, { id: "b", role: "assistant", content: [{ type: "thinking", thinking: "do-not-copy" }, { type: "text", text: "旧课文字" }] }] }));
	assert.equal((await send(workspacePath, { action: "register", root: high })).status, 403);
	assert.ok(!(await fetch(base + workspacePath)).ok);
	const a = await select(await realpath(high));
	const b = await select(await realpath(other));
	const provider = "classroom-local";
	const initial = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "本机测试模型", baseURL: endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision: initial.revision, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const options = await workspace();
	assert.ok(options.permissions.some(o => o.value === "read-only"));
	const old = await workspace<LegacyCourse[]>({ action:"legacy" });
	assert.equal(old.length,1);
	const archive = await workspace({ action:"legacy-view", key:old[0]!.key });
	assert.match(JSON.stringify(archive), /旧课文字/);
	assert.doesNotMatch(JSON.stringify(archive), /do-not-copy/);
	await workspace({ action:"import", keys:[old[0]!.key], space:b.id });
	assert.ok(existsSync(resolve(legacy,"chat_old.json")));
	await workspace({ action: "switch", space: a.id });
	await workspace({ action: "default-permission", permission: "read-only" });
	const { id } = await (await api("/api/chats", { title:"导数和切线" })).json();
	const info = async () => (await workspace()).courses[id]!;
	assert.equal((await info()).permission,"read-only");
	assert.equal((await info()).spaceId, a.id);
	assert.equal((await info()).mode, "learn");
	assert.equal((await send(workspacePath, { action:"bind", ids:[id], space:b.id })).status,409);
	assert.equal((await send(workspacePath, { action:"course", course:id, permission:"danger-full-access" })).status,400);
	await workspace({ action:"switch", space:b.id });
	assert.equal((await info()).spaceId, a.id);
	await workspace({ action:"switch", space:a.id });
	const enter = await api("/api/chat", { chatId:id, input:{ type:"text", text:"我会算斜率，但不懂导数。" } });
	await enter.body?.cancel();
	const first = await (await api("/api/chats/" + id + "/stream")).text();
	assert.match(first, /\[DONE\]/);
	assert.doesNotMatch(first, /"type":"error"/);
	assert.equal(requests.length, 1);
	assert.ok(!requests[0]?.tools.some(t => t.function.name === "write"));
	assert.ok(requests[0]?.tools.some(t => t.function.name === "delegate_to_assistant"));
	const voice = process.env.LH_DSH_VOICE_MODEL;
	const audio = resolve(home, "quiz.wav");
	if (voice) {
		synthesizeWindowsSpeech(audio);
		await api("/api/stt/local/model?engine=sensevoice", { folder:resolve(voice) });
		await until(async () => (await (await api("/api/stt/local?engine=sensevoice")).json()).model.state === "ready", "Local voice did not become ready");
	}
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless:true, channel:"chrome", defaultViewport: { width: 1520, height: 990 },
		args: voice ? ["--use-fake-ui-for-media-stream","--use-fake-device-for-media-stream","--use-file-for-fake-audio-capture=" + audio] : [] });
	const page = await browser.newPage();
	page.setDefaultTimeout(20000);
	const shots = process.env.LH_DSH_SCREENSHOTS;
	const shot = async (name:string) => { if (shots) await page.screenshot({ path: resolve(shots, name + ".png") as `${string}.png` }); };
	const uploads: string[] = [], errors: string[] = [];
	let visit = 0;
	page.on("pageerror", err => errors.push("visit " + visit + " " + String(err).slice(0,180)));
	await page.setRequestInterception(true);
	page.on("request", request => {
		const url = new URL(request.url());
		if (url.pathname.startsWith("/api/stt/transcribe/") || url.pathname === "/api/stt/token") uploads.push(url.pathname);
		if (url.origin !== base) return void request.abort();
		void request.continue({ headers: { ...request.headers(), ...headers } });
	});
	const selector = (name:string) => '[data-testid="' + name + '"]';
	const click = async (s:string) => page.locator(selector(s)).click();
	const draft = selector("thinking-field") + ' [contenteditable="true"]';
	const title = async (s:string) => page.waitForFunction(s => document.body.innerText.includes(s), {}, s);
	const submit = async (s:string) => {
		await page.waitForSelector("[data-question-options] [data-kbdrow]", { visible:true });
		await page.$$eval("[data-question-options] [data-kbdrow]", (items, text) => (items.find(el => el.textContent?.includes(text)) as HTMLButtonElement).click(), s);
		await page.locator(selector("question-dock") + ' button[type="submit"]:enabled').click();
	};
	const open = async () => {
		visit++;
		await page.goto(base + "/chat/" + id);
		await page.waitForSelector(selector("dsh-access"));
		await page.waitForSelector(selector("question-dock"),{ visible:true });
		await page.waitForNetworkIdle({ idleTime:400, concurrency:3 });
	};
	const check = async (s:string) => {
		assert.match(await page.$eval(draft, el => el.textContent ?? ""), new RegExp(s));
	};
	const noteFile = resolve(high,"DSHLearn/导数和切线/课堂笔记.md");
	const job = async () => (await workspace()).tasks.find(t => t.course === id && t.kind === "notes");
	const state = async (s:string) => until(async () => (await job())?.status === s, "Expected note status " + s);
	try {
		await open();
		await page.waitForSelector(draft,{visible:true});
		await page.click(draft);
		await page.keyboard.type("我先算出这个点是（2，4）。");
		await check("我先算出这个点");
		if (voice) {
			await click("dictation-toggle");
			await page.waitForFunction(() => document.querySelector('[data-testid="dictation-bar"]')?.textContent?.includes("停止"));
			const started = Date.now();
			// Reproduce a routed model id and a long recording in the question dock.
			const stress = await page.addStyleTag({ content:
				'[data-testid=stats-model] > span:first-child::before { content: "deepseek-v4.1-flash-free-long-name-" }' +
				'[data-testid=dictation-bar] [data-testid=dictation-toggle]::after { content: "999s" }' });
			for (const width of [1520, 880, 640]) {
				await page.setViewport({ width, height: 990 });
				await wait(300);
				const failures = await page.evaluate(() => {
					const row = document.querySelector('[data-testid="stats-bar"]')!;
					const bounds = row.getBoundingClientRect();
					const boxes: DOMRect[] = [];
					return ["dsh-access", "dictation-toggle", "dictation-cancel", "dictation-meter", "stats-model", "stats-thinking"].filter(name => {
						const el = row.querySelector('[data-testid="' + name + '"]')!;
						const r = el.getBoundingClientRect();
						const overlaps = boxes.some(b => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
						boxes.push(r);
						return overlaps || r.width < 12 || r.left < bounds.left - 1 || r.right > bounds.right + 1 ||
							!el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
					});
				});
				assert.deepEqual(failures, [], "Recording controls at width " + width);
			}
			await stress.evaluate(el => el.remove());
			await page.setViewport({ width: 1520, height: 990 });
			await wait(Math.max(300, 5400 - (Date.now() - started)));
			const [res] = await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/stt/transcribe/sensevoice")),click("dictation-toggle")]);
			assert.equal(res.status(),200);
			const transcript = (await res.json()).text;
			assert.ok(transcript.length > 3);
			await page.waitForFunction((s,t) => document.querySelector(s)?.textContent?.includes(t),{}, draft, transcript);
			assert.deepEqual(uploads, ["/api/stt/transcribe/sensevoice"]);
			assert.equal(requests.length,1);
		}
		await page.click(draft);
		await page.keyboard.press("End");
		await page.keyboard.type("我想再算一下。");
		await check("我想再算一下");
		// Revise dictated text in the focused answer before committing it.
		await page.keyboard.down("Control"); await page.keyboard.press("a"); await page.keyboard.up("Control");
		await page.keyboard.type("我用纵坐标除以横坐标，4 除以 2 等于 2。这样算对吗？");
		await check("我用纵坐标除以横坐标");
		assert.equal(requests.length, 1);
		await shot("classroom-quiz");
		await click("dsh-tasks");
		await click("dsh-take-notes");
		await state("approval");
		assert.equal(notes,0);
		assert.equal(existsSync(noteFile),false);
		await title("等待授权");
		await shot("classroom-approval");
		for (const [width,height] of [[960,740],[680,760],[1520,990]] as const) {
			await page.setViewport({width,height});
			await wait(340);
			if (width < 1400) await shot("classroom-narrow-" + width);
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
		}
		await submit("斜率是 2");
		await title("再试一次");
		assert.equal(teacher,2);
		await page.locator(selector("dsh-panel") + " " + selector("dsh-access")).click();
		await click("dsh-access-option-workspace-write");
		await until(async () => notes === 1, "First note never started");
		await page.waitForSelector(draft,{visible:true});
		await page.click(draft);
		await page.keyboard.type("求导以后是 2x，我再代入 2。");
		await click("dsh-mode-smart");
		await until(async () => (await info()).mode === "smart", "Smart mode");
		await click("dsh-lane");
		const laneMenu = selector("dsh-lane-menu");
		await page.waitForSelector(laneMenu, { visible: true });
		assert.deepEqual(await page.$$eval(laneMenu + ' [role="menuitemradio"]', items => items.map(i => i.getAttribute("value"))), ["","learn","create"]);
		if (shots) {
			const b = await page.$eval(laneMenu, el => el.getBoundingClientRect().toJSON());
			await page.screenshot({ path: resolve(shots, "smart-lane.png") as `${string}.png`,
				clip: { x: Math.max(0, b.x - 350), y: Math.max(0, b.y - 62), width: b.width + 400, height: b.height + 90 } });
		}
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await until(async () => (await info()).nextLane === "create", "Creator override was not saved");
		await page.locator(selector("dsh-creator-input")).fill("暂停讲课，一起改网页");
		await click("dsh-creator-send");
		await title("切线.html 已完成");
		assert.match(await readFile(resolve(high,"切线.html"),"utf8"), /切线示意/);
		await check("求导以后是 2x，我再代入 2。");
		await shot("classroom-create");
		assert.equal((await info()).lastLane, "create");
		assert.equal((await info()).nextLane, undefined);
		gates[0]!.resolve();
		await state("completed");
		await until(async () => existsSync(noteFile), "Missing course note");
		assert.ok(!existsSync(resolve(other,"DSHLearn")));
		assert.match(await readFile(noteFile,"utf8"),/课堂要点 1/);
		await click("dsh-result");
		await title("课堂要点 1");
		await click("dsh-edit");
		const editor = selector("dsh-note-editor");
		await page.click(editor);
		await page.keyboard.down("Control"); await page.keyboard.press("End"); await page.keyboard.up("Control");
		await page.keyboard.type("\n易错点：从原点到曲线的割线和切线不同。");
		await click("dsh-save");
		await until(async () => (await readFile(noteFile,"utf8")).includes("易错点：从原点到曲线的割线和切线不同。"), "Shared editor save");
		await check("求导以后是 2x，我再代入 2。");
		await shot("classroom-notes");
		await click("dsh-edit");
		await page.waitForSelector(".ds-markdown", { visible:true });
		await title("易错点");
		const preview = await page.$eval(".ds-markdown", el => el.textContent ?? "");
		assert.match(preview, /f′\(x\) = 2x/);
		assert.doesNotMatch(preview, /DSHLearn:(?:begin|end)/);
		await shot("classroom-note-preview");
		await click("dsh-tasks"); await click("dsh-take-notes");
		await until(async () => notes === 2, "Second note never started");
		await writeFile(noteFile,(await readFile(noteFile,"utf8")).replace("易错点：从原点到曲线的割线和切线不同。","补充：割线经过两点，切线看局部变化率。"));
		gates[1]!.resolve();
		await state("completed");
		assert.match(await readFile(noteFile,"utf8"),/课堂要点 2[\s\S]*补充：割线经过两点，切线看局部变化率。/);
		await click("dsh-take-notes");
		await until(async () => notes === 3, "Third note never started");
		await writeFile(noteFile,(await readFile(noteFile,"utf8")).replace("课堂要点 2","我的订正：先求导，再代入横坐标。"));
		gates[2]!.resolve();
		await state("conflict");
		await page.waitForSelector('[data-testid="dsh-task"][data-status="conflict"]');
		await page.$eval('[data-testid="dsh-task"][data-status="conflict"]', box => Array.from(box.querySelectorAll("button")).find(b => b.textContent === "查看差异")?.click());
		await page.waitForSelector(selector("dsh-conflict"));
		await page.$eval(selector("dsh-conflict"), box => box.scrollIntoView({ block:"center" }));
		await shot("classroom-conflict");
		await page.$eval(selector("dsh-conflict"), box => Array.from(box.querySelectorAll("button")).find(b => b.textContent === "保留原件")!.click());
		await state("cancelled");
		assert.match(await readFile(noteFile,"utf8"),/我的订正：先求导，再代入横坐标。/);
		await workspace({ action:"course", course:id, notes:false, mode:"learn" });
		await click("dsh-close-panel");
		await check("求导以后是 2x，我再代入 2。");
		await page.goto("about:blank");
		await restart();
		await open();
		await title("再试一次");
		await check("求导以后是 2x，我再代入 2。");
		const turns = await workspace<CreatorTurn[]>({action:"creator-read",course:id});
		assert.equal(turns.at(-1)?.status,"completed");
		assert.equal(teacher,2);
		await submit("斜率是 4");
		await title("复测通过");
		assert.equal(teacher,3);
		assert.equal(notes,3);
		const evidence = await workspace<MasteryEntry[]>({action:"mastery",space:a.id});
		assert.deepEqual(evidence.flatMap(e => e.attempts.map(a => a.correct)),[true,false]);
		assert.deepEqual(await workspace({action:"mastery",space:b.id}),[]);
		await click("dsh-tools");
		await page.$eval(".ds-panel nav", nav => Array.from(nav.querySelectorAll("button")).find(b => b.textContent === "掌握证据")!.click());
		await page.waitForSelector(selector("dsh-evidence"));
		await shot("classroom-evidence");
		await click("dsh-library");
		await title("全局课程");
		await shot("classroom-library");
		await page.click('[aria-label="关闭全局课程"]');
		await click("settings-entry");
		await click("settings-nav-flavor");
		await page.waitForSelector(selector("dsh-note-path"));
		await wait(260);
		await shot("classroom-flavor");
		await page.locator(".ds-subagents summary").click();
		const limits = selector("dsh-delegation-limits");
		await page.waitForSelector(limits, { visible:true });
		await page.locator(limits + " input").fill("2");
		await page.locator(limits + " button:enabled").click();
		await title("已更新 DSH 子代理运行限制");
		const settings = await workspace<{ limits:{maxDepth:number} }>({action:"models"});
		assert.equal(settings.limits.maxDepth,2);
		await page.$eval(limits, box => box.scrollIntoView({block:"end"}));
		await shot("classroom-limits");
		assert.deepEqual(errors,[]);
		t.diagnostic("Two grades, one same-session Creator action, three background updates, one resolved conflict and one restart.");
	} catch (err) {
		await shot("classroom-error").catch(() => {});
		t.diagnostic("Synthetic course only · requests " + requests.length + " teacher " + teacher + " notes " + notes + " creator " + creator);
		t.diagnostic("Browser issues " + errors.join(", "));
		t.diagnostic((await page.evaluate(() => document.body.innerText)).slice(-900));
		t.diagnostic("Task " + (await job())?.stage);
		throw err;
	} finally {
		for (const g of gates) g.resolve();
		await browser.close();
	}
});
