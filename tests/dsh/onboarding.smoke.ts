import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("packaged DSH · first-run setup, one model, real Creator tool, same-course teaching and written requests",
	{ timeout: 145000 }, async t => {
	let creator = 0, teacher = 0, notes = 0, handout = 0;
	const newTitle = "导数入门与切线方程";
	let rename = false;
	const fixture = await tutorFixture(t, n => {
		const r = fixture.requests[n - 1]!;
		const prompt = JSON.stringify(r.messages);
		if (rename) {
			if (prompt.includes(newTitle)) return "课程名称已更新。";
			return { name: "rename_course", input: { title: newTitle } };
		}
		if (prompt.includes("本课输出目录")) {
			if (prompt.includes("完整的 Markdown 复习讲义")) { handout++; return "# 切线讲义\n\n练习：用导数求斜率。"; }
			notes++;
			return "## 课堂摘要\n\n切线的斜率是导数。";
		}
		if (r.tools.some(item => item.function.name === "write")) {
			if (++creator === 1) return { name:"write", input:{ file_path:"切线示例.html", content:"<p>y = 4x - 4</p>" } };
			return "切线示例已经创建。";
		}
		teacher++;
		return "一起读一读切线方程，斜率就是四。";
	});
	const { home, endpoint, requests } = fixture;
	const { base, headers, workspace, select, api } = await desktopFixture(t, fixture);
	const dir = resolve(home, "我的第一节课");
	await mkdir(dir);
	const space = await select(await realpath(dir));
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless:true, channel:"chrome", defaultViewport:{ width:1360, height:900 } });
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(String(e).slice(0,200)));
	page.setDefaultTimeout(18000);
	await page.setRequestInterception(true);
	page.on("request", request => {
		if (new URL(request.url()).origin !== base) return void request.abort();
		void request.continue({ headers:{ ...request.headers(), ...headers } });
	});
	const sel = (key:string) => '[data-testid="' + key + '"]';
	const click = (key:string) => page.locator(sel(key)).click();
	const see = (text:string) => page.waitForFunction(s => document.body.innerText.includes(s), {}, text);
	const shot = async (name:string) => {
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "onboarding-" + name + ".png") as `${string}.png` });
	};
	const editor = sel("composer") + ' [contenteditable="true"]';
	const submit = async (draft?:string) => {
		await page.waitForSelector(editor, {visible:true});
		await page.click(editor);
		if (draft) { assert.equal(await page.$eval(editor, e => e.textContent?.trim()),""); await page.keyboard.sendCharacter(draft); }
		await page.waitForSelector(sel("composer") + ' button[aria-label="发送"]:enabled');
		await page.keyboard.press("Enter");
	};
	const pressed = (mode:string) => page.waitForSelector(sel("dsh-mode-" + mode) + '[aria-pressed="true"]');
	const checkControls = async () => {
		const failures = await page.evaluate(() => {
			const dock = document.querySelector("[data-attachment-composer]")!.getBoundingClientRect();
			const errors = [];
			let previous = 0;
			for (const name of ["attach-files","dsh-access","dictation-toggle","stats-model","stats-thinking","submit"]) {
				const button = document.querySelector(name === "submit" ? "[data-testid=composer] button[type=submit]" :
					'[data-testid="' + name + '"]')!;
				const r = button.getBoundingClientRect();
				if (r.width < 10 || r.left < previous - 1 || r.right > dock.right + 1 || r.top < dock.top || r.bottom > dock.bottom) errors.push(name);
				previous = r.right;
			}
			return errors;
		});
		assert.deepEqual(failures,[], "Composer controls must remain visible without overlapping");
	};
	try {
		await page.goto(base + "/chat/new");
		await page.waitForSelector(sel("dsh-access"));
		await page.waitForNetworkIdle({idleTime:500, concurrency:3});
		await pressed("learn");
		assert.equal(await page.$eval(sel("dsh-course-space"), e => e.textContent),space.name);
		await shot("start");
		await checkControls();
		await click("dsh-access");
		await page.waitForSelector(sel("dsh-access-menu"), { visible: true });
		await shot("access-options");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Escape");
		await page.waitForSelector(sel("dsh-access-menu"), { hidden: true });
		await click("dsh-access");
		await click("dsh-access-option-workspace-write");
		await click("dsh-mode-create");
		await pressed("create");
		const opening = "帮我做一个切线网页";
		await submit(opening);
		await page.locator(sel("setup-dialog") + " .dsh-add").click();
		for (const [field,value] of [['input[placeholder="例如 本机模型"]',"本地课堂"],['input[placeholder="例如 local-model"]',"course-lab"],
			['input[type="url"]',endpoint],['input[placeholder="model-id"]',"tutor"],['input[type="password"]',"local-fixture"]] as const) {
			await page.locator(".dsh-editor " + field).fill(value);
		}
		await page.locator('.dsh-editor button[type="submit"]').click();
		await click("setup-trigger-strong");
		assert.equal(await page.$$(sel("setup-slot-cheap") + ", " + sel("setup-slot-vision")).then(list => list.length),0);
		await click("model-option-tutor");
		await shot("model");
		await click("setup-save");
		await page.waitForSelector(sel("setup-dialog"),{ hidden:true });
		await page.waitForNetworkIdle({idleTime:400,concurrency:3});
		assert.equal(await page.$eval(editor, e => e.textContent),opening);
		assert.equal(requests.length,0);
		await submit();
		await see("切线示例已经创建");
		await pressed("create");
		const course = new URL(page.url()).pathname.split("/").at(-1)!;
		const preferences = async () => (await workspace()).courses[course]!;
		assert.equal((await preferences()).spaceId,space.id);
		assert.equal((await preferences()).mode,"create");
		assert.equal(await readFile(resolve(dir,"切线示例.html"),"utf8"),"<p>y = 4x - 4</p>");
		assert.equal(creator,2);
		assert.equal(teacher,0);
		await click("dsh-mode-learn");
		await pressed("learn");
		await submit("教我理解这个例子");
		await see("一起读一读切线方程");
		assert.equal(teacher,1);
		assert.ok(requests[2]!.tools.some(item => item.function.name === "delegate_to_assistant"));
		assert.ok(!requests[2]!.tools.some(item => item.function.name === "write"));
		await click("dsh-mode-smart");
		await pressed("smart");
		const lane = sel("dsh-lane");
		const menu = sel("dsh-lane-menu");
		await click("dsh-lane");
		await page.waitForSelector(menu, { visible: true });
		await page.keyboard.press("Escape");
		await page.waitForSelector(menu, {hidden: true});
		assert.equal(await page.$eval(lane, e => e === document.activeElement), true);
		for (const value of ["learn", ""]) {
			await click("dsh-lane");
			await page.locator(menu + ' button[value="' + value + '"]').click();
			await page.waitForFunction((selector, v) => document.querySelector(selector)?.getAttribute("value") === v, {}, lane, value);
			assert.equal((await preferences()).nextLane, value || undefined);
		}
		await submit("顺便把课堂整理成笔记，再生成一份复习讲义，我继续上课");
		for (let i = 0; i < 110; i++) {
			if ((await workspace()).tasks.filter(job => job.status === "completed").length >= 2) break;
			await wait(160);
		}
		const jobs = (await workspace()).tasks;
		assert.deepEqual(jobs.map(job => job.kind + " " + job.status).sort(), ["handout completed","notes completed"]);
		for (const job of jobs) {
			assert.equal(job.course,course);
			assert.ok(job.file?.startsWith("DSHLearn/"));
			assert.match(await readFile(resolve(dir,job.file!),"utf8"), /导数/);
		}
		assert.equal(notes,1);
		assert.equal(handout,1);
		assert.equal(teacher,1);
		assert.equal(creator,2);
		assert.ok(requests.every(r => r.model === "tutor"));
		await see("本轮 · 后台助教");
		await click("dsh-tasks");
		await page.waitForSelector(sel("dsh-task-output"));
		await page.waitForSelector(".ds-feedback", {hidden:true});
		await shot("tasks");
		await checkControls();
		await click("stats-model");
		await page.waitForSelector(sel("model-option-tutor"), {visible:true});
		await page.keyboard.press("Escape");
		await page.waitForSelector(sel("model-menu"), {hidden:true});
		await click("dsh-close-panel");
		await page.waitForSelector(sel("dsh-panel"),{hidden:true});
		for (const width of [960,640]) {
			await page.setViewport({width,height:720});
			await wait(400);
			await checkControls();
			await shot("width-" + width);
		}
		await page.setViewport({width:1360,height:900});
		await click("dsh-mode-learn");
		await pressed("learn");
		rename = true;
		await submit("能直接改本课的标题吗？换个直观的名字。");
		await see("课程名称已更新。");
		const renamed = async () => page.waitForFunction(title =>
			document.querySelector("[data-plugin-chrome-title]")?.textContent === title &&
			document.querySelector('[data-testid="session-list"]')?.textContent?.includes(title), {}, newTitle);
		await renamed();
		const record = await (await api("/api/chats/" + course)).json();
		assert.equal(record.title, newTitle);
		assert.equal(record.messages.filter((m: { toolName?: string }) => m.toolName === "rename_course").length, 1);
		assert.equal((await preferences()).spaceId, space.id);
		await page.reload();
		await renamed();
		assert.equal(new URL(page.url()).pathname, "/chat/" + course);
		await shot("rename");
		assert.deepEqual(errors,[]);
	} catch (error) {
		t.diagnostic((await page.evaluate(() => document.body.innerText)).slice(-900));
		t.diagnostic(JSON.stringify({ creator, teacher, notes, handout, errors }));
		await shot("error");
		throw error;
	} finally { await browser.close(); }
});
