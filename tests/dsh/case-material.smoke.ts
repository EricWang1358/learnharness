import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { COOL_UI_PROMPT_VERSION } from "../../src/core/ui-effects.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

// Real desktop host, DSH worker and Chromium. Synthetic courses and a loopback
// provider only. Keep this independent of the grading-recovery smoke.
test("linked practice and lesson parts survive changing formats, a narrow viewport and a host restart", {
	timeout: 135_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const passage = "同一条支付通知可能重复到达。下面的处理器在入账后记录订单号。\n\n~~~python\n" +
		"seen = set()\ndef process(order):\n    if order in seen:\n        return\n    credit(order)\n    seen.add(order)\n~~~";
	const trace = "若第二次收到同一个订单号时第一次调用已正常返回，会入账几次？";
	const repair = "如果入账后、记录前进程崩溃，重试会发生什么？请给出一种修复。";
	const problem = (statement: string, caseMaterial?: string) => ({
		name: "problem", input: { mode: "composition", statement, caseMaterial, modelSolution: "只在批改后展示" },
	});
	let practice = 0, teaching = 0;
	const fixture = await tutorFixture(t, n => {
		const tools = fixture.requests[n - 1]!.tools ?? [];
		if (tools.some(tool => tool.function.name === "problem")) {
			switch (++practice) {
				case 1: return problem(trace + "\nA. 一次\nB. 两次", passage);
				case 2: case 5: return { name: "conclude", input: { outcome: "solved", verdict: "正确", rung: null, missClass: null, retest: false } };
				case 4: return problem(repair, "@previous");
				case 7: return problem("独立题。请解释消息队列的作用。");
				default: return "可以继续追问。";
			}
		}
		if (tools.some(tool => tool.function.name === "probe")) {
			if (++teaching === 1) return { name: "probe", input: {
				question: trace, caseMaterial: passage, options: [{ label: "一次" }, { label: "两次" }],
				correctAnswer: "一次", explanation: "正常返回前记录了订单号。",
			} };
			if (teaching === 2) return { name: "recall", input: {
				question: repair, caseMaterial: "@previous", correctAnswer: "用唯一键与同一事务保证幂等。",
			} };
		}
		return "支付通知与幂等性";
	});
	const { base, headers, select, api, restart } = await desktopFixture(t, fixture);
	const dir = resolve(fixture.home, "消息处理");
	await mkdir(dir);
	await select(await realpath(dir));
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "case-fixture", id = "tutor";
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "Local", api: "openai-completions",
		models: [id], baseURL: fixture.endpoint, key: "local-fixture" });
	const slot = { model: { provider, id } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	await api("/api/settings/appearance", { uiEffects: { promptVersion: COOL_UI_PROMPT_VERSION }, proseFontSize: 18, questionFontSize: 22 }, "PUT");
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({
		channel: "chrome", headless: true, defaultViewport: { width: 1360, height: 920 },
		// Match Electron's scroll affordance and the space it reserves on Windows.
		ignoreDefaultArgs: ["--hide-scrollbars"],
	});
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(16_000);
		await page.setRequestInterception(true);
		page.on("request", request => {
			if (new URL(request.url()).origin !== base) return void request.abort();
			if (request.url() === base + "/api/chat" && request.method() === "POST") {
				t.diagnostic("Input " + JSON.parse(request.postData()!).input.type);
			}
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const stable = async () => {
			await page.waitForSelector('[data-testid="dsh-access"]');
			await page.evaluate(() => document.fonts.ready.then(() => {}));
			await page.waitForFunction(() => document.getAnimations()
				.every(a => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));
		};
		const capture = async (name: string) => {
			if (!process.env.LH_DSH_SCREENSHOTS) return;
			await stable();
			await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "case-" + name + ".png") as `${string}.png` });
		};
		const start = async (isPractice: boolean) => {
			const { id: chatId } = await (await api("/api/chats", { title: "支付通知与幂等性", ...(isPractice && { kind: "practice" }) })).json();
			await (await api("/api/chat", { chatId, input: { type: "text", text: "用支付重试的案例逐问考我。" } })).text();
			const wire = await (await api("/api/chats/" + chatId + "/stream")).text();
			assert.match(wire, /\[DONE\]/);
			assert.doesNotMatch(wire, /"type":"error"/);
			const url = base + "/chat/" + chatId;
			await page.goto(url);
			return url;
		};
		const practiceDock = '[data-testid="practice-dock"]', lessonDock = '[data-testid="question-dock"]';
		const check = async (dock: string, expected: string) => {
			await page.waitForFunction((sel, text) => {
				const root = document.querySelector(sel);
				return root?.textContent?.includes(text) && root.querySelector("[data-case-material]")?.textContent?.includes("credit(order)");
			}, {}, dock, expected);
			await stable();
			const shape = await page.$eval(dock, el => {
				const shared = el.querySelector("[data-case-material]")!;
				const material = shared.querySelector("[id]")!;
				const body = el.querySelector("[data-dock-scroll-area]")!;
				const stem = body.querySelector(".lh-question-text")!.getBoundingClientRect();
				const box = body.getBoundingClientRect();
				return { clear: shared.getBoundingClientRect().bottom <= body.getBoundingClientRect().top + 1,
					completeStem: stem.top >= box.top - 1 && stem.bottom <= box.bottom + 1,
					fitsDesktop: innerWidth < 1000 || material.scrollHeight <= material.clientHeight + 1,
					copies: el.textContent!.split("同一条支付通知").length - 1,
					privateText: /@previous|只在批改后展示|唯一键与同一事务/.test(el.textContent!),
					horizontalOverflow: el.scrollWidth > el.clientWidth + 1 };
			});
			assert.deepEqual(shape, { clear: true, completeStem: true, fitsDesktop: true, copies: 1, privateText: false, horizontalOverflow: false });
		};
		await start(true);
		await check(practiceDock, trace);
		await capture("practice");
		await page.locator('[data-practice-option="A"]').click();
		const toggle = practiceDock + " [data-case-material] button";
		await page.focus(toggle);
		await page.keyboard.press("Enter");
		await page.waitForSelector(toggle + '[aria-expanded="false"]');
		assert.equal(practice, 1);
		const field = '[data-testid="practice-thinking-field"] [contenteditable="true"]';
		assert.equal(await page.$eval(field, el => el.textContent), "A");
		await page.locator('[data-testid="practice-send"]').click();
		const next = '[data-testid="next-problem-button"]';
		const advance = async () => {
			await page.waitForSelector(next + ":enabled", { visible: true });
			await stable();
			const hit = await page.$eval(next, el => {
				const rect = el.getBoundingClientRect();
				return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
			});
			assert.ok(hit, "Next must be reachable after the card's height animation");
			await page.locator(next).click();
		};
		await advance();
		await page.setViewport({ width: 680, height: 700 });
		await check(practiceDock, repair);
		await capture("practice-narrow");
		const scroll = await page.$eval(practiceDock, el => {
			const material = el.querySelector<HTMLElement>("[data-case-material] [id]")!;
			const question = el.querySelector<HTMLElement>("[data-dock-scroll-area]")!;
			const top = question.getBoundingClientRect().top;
			material.scrollTop = material.scrollHeight;
			question.scrollTop = question.scrollHeight;
			return { scrolled: material.scrollTop > 0, steady: Math.abs(question.getBoundingClientRect().top - top) < 1,
				reachable: [material, question].every(panel => panel.scrollHeight <= panel.clientHeight + panel.scrollTop + 1) };
		});
		assert.deepEqual(scroll, { scrolled: true, steady: true, reachable: true });
		await capture("practice-narrow-code");
		await page.reload();
		await check(practiceDock, repair);
		await page.click(field);
		await page.keyboard.type("transaction");
		await page.keyboard.press("Enter");
		await advance();
		await page.waitForFunction(sel => document.querySelector(sel)?.textContent?.includes("独立题"), {}, practiceDock);
		assert.equal(await page.$(practiceDock + " [data-case-material]"), null);
		const lastPractice = fixture.requests.findLast(req => req.tools?.some(tool => tool.function.name === "problem"))!;
		const replay = JSON.stringify(lastPractice.messages);
		assert.match(replay, /@previous/);
		assert.equal(replay.split("同一条支付通知").length, 2, "send the original passage only once");
		await page.setViewport({ width: 1360, height: 920 });
		const lesson = await start(false);
		await check(lessonDock, trace);
		const options = await page.$$(lessonDock + ' [role="radio"]');
		const labels = await Promise.all(options.map(button => button.evaluate(el => el.textContent)));
		await options[labels.findIndex(label => label?.includes("一次"))]!.click();
		await page.locator(lessonDock + ' button[type="submit"]').click();
		await check(lessonDock, repair);
		await page.goto("about:blank");
		await restart();
		await page.goto(lesson);
		await check(lessonDock, repair);
		assert.equal(teaching, 2, "restoring the card must not call the model");
		await capture("teaching-recovered");
	} catch (error) {
		t.diagnostic("Provider calls: practice=" + practice + ", teaching=" + teaching);
		const [page] = (await browser.pages()).filter(p => p.url().startsWith(base));
		if (page && process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "failure.png") as `${string}.png` });
		throw error;
	} finally { await browser.close(); }
});
