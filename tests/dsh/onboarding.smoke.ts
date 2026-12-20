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
	const dictatedAnswer = "我的回答是：啊，我认为这个 agent 既要有 reactive 的特征，也要有 deliberative 的特征。同时呢通过不断的工具调用以及对结果返回的分析来调整计划。";
	const artifacts = "顺便把课堂整理成笔记，再生成一份复习讲义，我继续上课";
	let rename = false;
	const topics = ["执行轨迹与工具调用", "Token 成本和延迟", "生产环境排障", "只讲这道题"];
	let topicTurn = 0;
	const fixture = await tutorFixture(t, n => {
		const r = fixture.requests[n - 1]!;
		const prompt = JSON.stringify(r.messages);
		if (prompt.includes("Agent Observability")) {
			if (++topicTurn === 1) return { name: "ask_user_question", text: "选 B。", input: { questions: [{
				id: "topics", question: "这题里的哪些知识点想继续学？", multi_select: true,
				options: topics.map(label => ({ label })),
			}] } };
			return "从轨迹与生产排障开始。";
		}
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
		if (teacher === 2) return "你的分析提到了计划和反馈。";
		if (teacher === 3) return { calls: [
			{ name: "delegate_to_assistant", input: { kind: "notes", request: "整理切线课堂笔记。" } },
			{ name: "delegate_to_assistant", input: { kind: "handout", request: "生成切线复习讲义。" } },
		] };
		if (teacher === 4) return "两项任务均已安排，继续看切线。";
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
			const bar = document.querySelector("[data-testid=stats-bar]")!.getBoundingClientRect();
			const controls = ["dsh-access","dictation-toggle","stats-model","stats-thinking"];
			const errors: string[] = [];
			// A narrow composer puts the whole toolbar below the editor. Each row
			// must stay in order, aligned, in the viewport and usable.
			const stacked = dock.width <= 372;
			if (stacked && bar.top < dock.bottom) errors.push("toolbar overlaps editor");
			const rows = stacked ? [["attach-files","submit"], controls] : [["attach-files", ...controls,"submit"]];
			for (const [i, row] of rows.entries()) {
				const bounds = i ? bar : dock;
				let previous = dock.left;
				let center: number | undefined;
				for (const name of row) {
					const button = document.querySelector(name === "submit" ? "[data-testid=composer] button[type=submit]" :
						'[data-testid="' + name + '"]')!;
					const r = button.getBoundingClientRect();
					const y = r.top + r.height / 2;
					center ??= y;
					if (r.width < 10 || r.height < 10 || Math.abs(y - center) > 1 ||
						r.left < previous - 1 || r.right > dock.right + 1 || r.top < bounds.top || r.bottom > bounds.bottom ||
						r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight ||
						(!button.matches(":disabled") && !button.contains(document.elementFromPoint(r.left + r.width / 2, y)))) errors.push(name);
					previous = r.right;
				}
			}
			return errors;
		});
		assert.deepEqual(failures,[], "Composer controls must remain visible without overlapping");
	};
	const checkDraft = async () => {
		const box = await page.evaluate(() => {
			const stage = document.querySelector("[data-page-main-body]")!.getBoundingClientRect();
			const intro = document.querySelector(".ds-intro")!.getBoundingClientRect();
			const dock = document.querySelector(".ds-draft-input")!.getBoundingClientRect();
			const input = document.querySelector("[data-attachment-composer]")!.getBoundingClientRect();
			const above = intro.top - stage.top, below = dock.top - intro.bottom;
			return { share: above / (above + below), bottomInset: stage.bottom - input.bottom,
				center: (input.left + input.right - stage.left - stage.right) / 2,
				fits: above >= 0 && below >= 0 && input.left >= stage.left && input.right <= stage.right && input.bottom <= stage.bottom };
		});
		assert.ok(box.fits && Math.abs(box.center) < 1, JSON.stringify(box));
		assert.ok(Math.abs(box.share - 0.382) < 0.01, JSON.stringify(box));
		assert.ok(box.bottomInset >= 6 && box.bottomInset <= 24, JSON.stringify(box));
	};
	try {
		await page.goto(base + "/chat/new");
		await page.waitForSelector(sel("dsh-access"));
		// The toolbar is server-rendered. A quiet network can still have
		// the initial workspace request in flight.
		await page.waitForFunction(root => document.querySelector('[data-testid="dsh-course-space"]')?.getAttribute("title") === root, {}, space.root);
		await pressed("learn");
		assert.equal(await page.$eval(sel("dsh-course-space"), e => e.textContent),space.name);
		const modeLabels = async (visible: boolean) => {
			await page.waitForFunction(show => {
				const buttons = Array.from(document.querySelectorAll('[data-testid="dsh-toolbar"] .ds-segment button'));
				return buttons.length === 3 && buttons.every(btn => {
					const label = btn.querySelector(".ds-mode-label");
					return label && btn.getAttribute("aria-label") === label.textContent && btn.querySelector("svg")!.getBoundingClientRect().width > 0 &&
						(show ? label.getBoundingClientRect().width > 20 : label.getBoundingClientRect().width === 0);
				});
			}, {}, visible);
		};
		await page.hover(sel("dsh-mode-learn"));
		await modeLabels(false);
		await click("dsh-mode-learn");
		await modeLabels(true);
		await page.keyboard.press("Escape");
		await modeLabels(false);
		await page.focus(sel("dsh-mode-learn"));
		await page.keyboard.press("Enter");
		await modeLabels(true);
		await page.focus(sel("dsh-access"));
		await modeLabels(false);
		assert.ok(await page.$eval(sel("dsh-access"), btn => btn.getBoundingClientRect().width <= 34 &&
			btn.querySelector("svg")!.getBoundingClientRect().width > 0 && btn.querySelector(".ds-access-label")!.getBoundingClientRect().width === 0 &&
			btn.getAttribute("aria-label")?.includes(btn.querySelector(".ds-access-label")!.textContent!)));
		await shot("start");
		await checkDraft();
		await checkControls();
		await click("dsh-mode-smart");
		await pressed("smart");
		await page.click(editor);
		await modeLabels(false);
		await checkDraft();
		await page.setViewport({ width: 720, height: 520 });
		await page.waitForFunction(() => document.querySelector(".ds-intro > svg")?.getBoundingClientRect().height === 0);
		await checkDraft();
		await shot("compact-draft");
		await page.setViewport({ width: 1360, height: 900 });
		await page.waitForFunction(() => document.querySelector(".ds-intro > svg")!.getBoundingClientRect().height > 0);
		await click("dsh-access");
		await page.waitForSelector(sel("dsh-access-menu"), { visible: true });
		assert.equal(await page.$$eval(sel("dsh-access-menu") + ' [role="menuitemradio"]', options => options.filter(o => o.textContent?.trim()).length), 3);
		const blocked = await page.$eval(sel("dsh-access-menu"), menu => {
			// Probe the first animation frame deterministically. A clip can pass
			// a fast click through a visible menu to an unrelated panel tab.
			const effects = menu.getAnimations();
			for (const effect of effects) { effect.pause(); effect.currentTime = 0; }
			const misses = Array.from(menu.querySelectorAll("button")).filter(option => {
				const r = option.getBoundingClientRect();
				return !option.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
			}).map(option => option.value);
			for (const effect of effects) effect.finish();
			return misses;
		});
		assert.deepEqual(blocked, [], "Every permission choice should receive clicks as soon as the menu opens");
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
		await checkDraft();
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
		// Dictation and typing share this composer. “同时…分析” used to
		// bypass the teacher and send the entire answer to the assistant.
		await submit(dictatedAnswer);
		await see("你的分析提到了计划和反馈。");
		assert.equal(requests.length, 4, "one teaching turn without a separate classifier");
		assert.ok(JSON.stringify(requests[3]!.messages).includes(dictatedAnswer));
		assert.deepEqual((await workspace()).tasks, []);
		await submit(artifacts);
		await see("两项任务均已安排，继续看切线。");
		assert.ok(JSON.stringify(requests[4]!.messages).includes(artifacts));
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
		assert.equal(teacher,4);
		assert.equal(creator,2);
		assert.ok(requests.every(r => r.model === "tutor"));
		await see("本轮 · 主讲带学");
		await click("dsh-tasks");
		await page.waitForSelector(sel("dsh-task-output"));
		await page.waitForFunction(selector => {
			const reports = Array.from(document.querySelectorAll(selector));
			return reports.length === 2 && reports.every(el => el.textContent === "摘要待随本课消息发送");
		}, {}, sel("dsh-task-report"));
		await workspace({ action: "course", course, notes: false });
		await page.waitForSelector(".ds-feedback", {hidden:true});
		await shot("tasks");
		await checkControls();
		await click("stats-model");
		await page.waitForSelector(sel("model-option-tutor"), {visible:true});
		await page.keyboard.press("Escape");
		await page.waitForSelector(sel("model-menu"), {hidden:true});
		await click("dsh-close-panel");
		await page.waitForSelector(sel("dsh-panel"),{hidden:true});
		for (const width of [960,703,702,640]) {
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
		assert.doesNotMatch(JSON.stringify(requests[0]!.messages), /offer a topic choice/);
		const before = requests.length;
		await submit("Agent Observability 选哪项？A 只看输出 B 追踪工具调用、Token、延迟并用于线上排障");
		const card = sel("dsh-clarification");
		await page.waitForSelector(card, { visible: true });
		assert.equal(requests.length, before + 1);
		const instructions = JSON.stringify(requests[before]!.messages);
		assert.match(instructions, /offer a topic choice.*multi_select: true.*answer only/);
		assert.match(instructions, /One silent glance/);
		const boxes = await page.$$(card + ' input[type="checkbox"]');
		assert.equal(boxes.length, topics.length);
		await boxes[0]!.click();
		await boxes[2]!.click();
		await page.locator(card + " > div:last-child > button:last-child:enabled").click();
		await see("从轨迹与生产排障开始。");
		assert.equal(topicTurn, 2);
		const reply = JSON.stringify(requests.at(-1)!.messages.at(-1));
		assert.ok(reply.includes(topics[0]!) && reply.includes(topics[2]!), reply);
		assert.ok(!reply.includes(topics[1]!) && !reply.includes(topics[3]!), reply);
		assert.deepEqual(errors,[]);
	} catch (error) {
		t.diagnostic((await page.evaluate(() => document.body.innerText)).slice(-900));
		t.diagnostic(JSON.stringify({ creator, teacher, notes, handout, errors }));
		await shot("error");
		throw error;
	} finally { await browser.close(); }
});
