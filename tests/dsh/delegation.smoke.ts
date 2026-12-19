import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

for (const kind of ["handout","notes"] as const) test("packaged DSH · read, dispatch " + kind + " and grade while the assistant streams",
	{ timeout: 120000 }, async t => {
	const gate = Promise.withResolvers<void>();
	const output = kind === "notes" ? "笔记" : "讲义";
	let teacher = 0, writers = 0;
	async function* paper() {
		yield { content: "# 切线复习\n\n" };
		await gate.promise;
		yield { content: "斜率来自导数。请用同一个方法求 x = 3 时的斜率。" };
	}
	const fixture = await tutorFixture(t, n => {
		const r = fixture.requests[n - 1]!;
		const body = JSON.stringify(r.messages);
		if (body.includes("本课输出目录")) { writers++; return { stream: paper() }; }
		switch (++teacher) {
			case 1: return "开始练习切线。";
			case 2: return { name: "read", input: { file_path: "课程资料.txt" } };
			case 3: return { name: "delegate_to_assistant", input: { kind, request: "根据课程例题整理切线" + output + "，曲线为 y = x²。" } };
			case 4: return { name:"probe", input:{
				question:"曲线在 x = 2 处的切线斜率是多少？", explanation:"导数为 2x，代入 2 得到 4。",
				options: JSON.stringify([{ value:"four", label:"斜率是 4" }, { value:"two", label:"斜率是 2" }]), correctAnswer:"four",
			}, text:"先看看资料中的例子。" };
			case 5:
			case 7: return { name: "query_assistant_tasks", input: {} };
			case 6: return "回答正确，下一题可以改变切点。";
			default: return "再看一个例子。";
		}
	});
	t.after(() => gate.resolve());
	const { home, requests, endpoint } = fixture;
	const { api, base, headers, select, workspace } = await desktopFixture(t, fixture);
	const dir = resolve(home, "微积分测试");
	await mkdir(dir);
	await select(await realpath(dir));
	const original = "课堂例题编号 LX314，求曲线 y = x² 上的切线斜率。";
	await writeFile(resolve(dir, "课程资料.txt"), original);
	const panel = await (await api("/api/dsh-providers")).json();
	const provider = "local-tutor";
	await api("/api/dsh-providers", { action: "add", provider, name: "本机测试模型", baseURL: endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision: panel.revision, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "导数" })).json();
	await workspace({ action:"course", course:id, mode:"smart" });
	const head = await api("/api/chat", { chatId:id, input:{ type:"text",text:"教我理解切线" } });
	await head.body?.cancel();
	assert.match(await (await api("/api/chats/" + id + "/stream")).text(), /\[DONE\]/);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless:true, channel:"chrome", defaultViewport:{ width:1440, height:920 } });
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(String(e).slice(0,200)));
	page.setDefaultTimeout(16000);
	await page.setRequestInterception(true);
	page.on("request", request => {
		if (new URL(request.url()).origin !== base) return void request.abort();
		void request.continue({ headers:{ ...request.headers(), ...headers } });
	});
	const send = async (text: string) => {
		const selector = '[data-testid="composer"] [contenteditable="true"]';
		await page.waitForSelector(selector, {visible:true});
		await page.click(selector);
		await page.keyboard.sendCharacter(text);
		await page.waitForSelector('[data-testid="composer"] button[aria-label="发送"]:enabled');
		await page.keyboard.press("Enter");
	};
	const see = (text:string) => page.waitForFunction(s => document.body.innerText.includes(s), {}, text);
	try {
		await page.goto(base + "/chat/" + id);
		await see("开始练习切线");
		await page.waitForSelector('[data-testid="dsh-mode-smart"][aria-pressed="true"]');
		await send("读一下课程资料.txt，出一道题，顺便把切线整理成" + output + "。");
		await page.waitForSelector("[data-question-options] [data-kbdrow]", {visible:true});
		for (let i=0; !writers && i<80; i++) await wait(100);
		assert.equal(teacher, 4);
		assert.equal(writers, 1);
		const ongoing = await workspace();
		assert.equal(ongoing.tasks.length, 1);
		assert.equal(ongoing.tasks[0]?.status, "running");
		assert.equal(ongoing.tasks[0]?.kind, kind);
		if (kind === "notes") {
			assert.equal(ongoing.courses[id]?.notes, true);
			// The first explicit note is already running. Turn off further
			// updates before the *next* submission starts another billing cycle.
			await workspace({ action:"course", course:id, notes:false });
		}
		assert.equal(ongoing.courses[id]?.lastLane, "learn");
		assert.ok(requests.some(r => JSON.stringify(r.messages).includes("LX314")));
		assert.ok(requests.some(r => JSON.stringify(r.messages).includes("已交给后台助教")));
		assert.ok(!requests.some(r => r.tools?.some(tool => tool.function.name === "write")));
		await page.$$eval("[data-question-options] [data-kbdrow]", rows =>
			(rows.find(r => r.textContent?.includes("斜率是 4")) as HTMLButtonElement).click());
		await page.locator('[data-testid="question-dock"] button[type="submit"]:enabled').click();
		await see("回答正确，下一题");
		assert.equal(teacher, 6);
		assert.match(JSON.stringify(requests.at(-1)?.messages), /助教正在处理/);
		assert.match(JSON.stringify(requests.at(-1)?.messages), /elapsedMs/);
		assert.ok(!requests.some(r => JSON.stringify(r.messages).includes("本课输出目录") &&
			r.tools?.some(tool => tool.function.name === "query_assistant_tasks")));
		assert.equal((await workspace()).tasks[0]?.status, "running");
		assert.ok(!JSON.stringify(requests).includes("已完成的助教任务"));
		const editor = '[data-testid="composer"] [contenteditable="true"]';
		await page.waitForSelector(editor, {visible:true});
		await page.click(editor);
		await page.keyboard.sendCharacter("继续讲解");
		gate.resolve();
		for (let i=0; i<95 && (await workspace()).tasks[0]?.status!=="completed"; i++) await wait(100);
		const result = (await workspace()).tasks[0]!;
		assert.equal(result.status, "completed");
		assert.equal(result.reported, false);
		assert.match(await readFile(resolve(dir, result.file!), "utf8"), /切线复习/);
		assert.equal(await readFile(resolve(dir, "课程资料.txt"), "utf8"), original);
		await wait(500);
		assert.equal(teacher, 6);
		assert.equal(writers, 1);
		assert.equal(await page.$eval(editor, e => e.textContent), "继续讲解");
		assert.equal(await page.$eval(editor, e => e === document.activeElement), true);
		await page.keyboard.press("Enter");
		await Promise.all([see("再看一个例子"), see("助教摘要已随本课消息发送")]);
		assert.equal((await workspace()).tasks[0]?.reported, true);
		await page.locator('[data-testid="dsh-tasks"]').click();
		await page.waitForFunction(() => document.querySelector('[data-testid="dsh-task-report"]')?.textContent === "摘要已随本课消息发送");
		assert.equal(teacher, 8);
		assert.match(JSON.stringify(requests.at(-1)?.messages), /completed/);
		assert.match(JSON.stringify(requests.at(-1)?.messages), /已完成的助教任务/);
		assert.match(JSON.stringify(requests.at(-1)?.messages), kind === "notes" ? /课堂笔记\.md/ : /复习讲义\.md/);
		assert.equal(requests.length, 9);
		assert.deepEqual(errors, []);
	} catch (error) {
		t.diagnostic(JSON.stringify({teacher,writers,errors,tasks:(await workspace()).tasks.map(j => [j.kind,j.status,j.stage])}));
		t.diagnostic((await page.evaluate(() => document.body.innerText)).slice(-460));
		throw error;
	} finally {
		gate.resolve();
		await browser.close();
	}
});
