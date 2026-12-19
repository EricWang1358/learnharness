import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const editor = '[data-testid="composer"] [contenteditable="true"]';
const answer = '[data-testid="practice-thinking-field"] [contenteditable="true"]';
const next = '[data-testid="next-problem-button"]';
const choice = "【01卷 · 单选题】\n\n若 n 为 10，执行 for(i=0; ; i++) if(i>n/3) break; 后，i 为（ ）\n\nA、5\nB、6\nC、4\nD、3";
const blank = "【02卷 · 填空题】\n\n表达式 8 / 3 的整数结果为________。";

test("DSH new practice keeps the next keystroke, a single question and a clickable Next button", {
	timeout: 150_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	let turn = 0;
	const fixture = await tutorFixture(t, n => {
		if (!fixture.requests[n - 1]!.tools?.some(x => x.function.name === "problem")) return "C 语言练习";
		// The fixture deliberately reuses the problem tool id. Both occurrences
		// must survive in history while only the current one belongs in the dock.
		switch (++turn) {
			case 1: return { name: "problem", input: { mode: "recall", statement: choice, modelSolution: "i = 4" } };
			case 4: return { name: "problem", input: { mode: "recall", statement: blank, modelSolution: "8 / 3 = 2" } };
			case 2:
			case 5: return { name: "conclude", input: { outcome: "solved", verdict: "正确。", rung: null, missClass: null, retest: false } };
			default: return "继续练习请按回车。";
		}
	});
	const { base, headers, select, api } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "C语言");
	await mkdir(folder);
	await select(await realpath(folder));
	const provider = "local-practice", id = "deepseek-v4.1-flash-free-long-name";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "Local", api: "openai-completions",
		models: [id], modelDetails: [{ id, reasoningEfforts: { high: "high" } }], baseURL: fixture.endpoint, key: "local-fixture" });
	const slot = { model: { provider, id }, thinkingLevel: "high" };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1530, height: 1024 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(16_000);
		const inputs: string[] = [];
		await page.setRequestInterception(true);
		page.on("request", request => {
			if (new URL(request.url()).origin !== base) return void request.abort();
			if (request.url() === base + "/api/chat" && request.method() === "POST") {
				const { input } = JSON.parse(request.postData()!);
				if (input.type === "thinking" || input.type === "next") inputs.push(input.text ?? input.type);
			}
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const capture = async (name: string) => {
			if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({
				path: resolve(process.env.LH_DSH_SCREENSHOTS, "practice-" + name + ".png") as `${string}.png`,
			});
		};
		const settle = () => page.waitForFunction(() =>
			document.querySelector("[data-dock-viewport]")?.getAnimations({ subtree: true })
				.every(a => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));
		const checkDock = async () => {
			await settle();
			const gap = await page.$eval('[data-testid="stats-bar"]', el => innerHeight - el.getBoundingClientRect().bottom);
			assert.ok(Math.abs(gap - 20) < 2, "Match the lesson footer inset. Measured " + gap + "px");
			assert.equal(await page.$eval(answer, el => document.activeElement === el), true, "Focus the active practice field");
		};
		for (const [uiLanguage, proseFontSize, questionFontSize] of [["zh", 20, 32], ["en", 48, undefined]] as const) {
			turn = 0;
			inputs.length = 0;
			await api("/api/settings/general", { uiLanguage }, "PUT");
			await api("/api/settings/appearance", { proseFontSize, questionFontSize }, "PUT");
			await page.goto(base + "/chat/new?mode=practice");
			await page.waitForSelector('[data-testid="practice-props-chip"]', { visible: true });
			await page.waitForSelector('[data-testid="dsh-access"]');
			await page.locator(editor).click();
			await page.keyboard.type("按照上面的试题考我，不需要修改试题，使用原题考我");
			await page.keyboard.press("Enter");
			await page.waitForSelector(answer, { visible: true });
			await checkDock();
			const questionSize = (questionFontSize ?? proseFontSize) + "px";
			assert.equal(await page.$eval(answer, el => getComputedStyle(el).fontSize), proseFontSize + "px");
			for (const selector of ["[data-dock-scroll-area] .lh-prose", "[data-practice-option] .lh-prose"]) {
				assert.equal(await page.$eval(selector, el => getComputedStyle(el).fontSize), questionSize, selector);
			}
			assert.equal(await page.evaluate(() => document.body.innerText.split("01卷").length - 1), 1);
			const rows = await page.$$eval("[data-practice-option]", els => els.map(el => {
				const { top, bottom } = el.getBoundingClientRect();
				return { top, bottom, letter: el.getAttribute("data-practice-option") };
			}));
			assert.deepEqual(rows.map(row => row.letter), ["A", "B", "C", "D"]);
			assert.ok(rows.every((row, i) => row.bottom > row.top && (!i || row.top >= rows[i - 1]!.bottom)),
				"Each choice gets a separate row, even for short answers");
			await capture(uiLanguage + "-question");
			// At 48px the last option needs to scroll into the dock. It must
			// remain reachable and selecting it must still allow a correction.
			await page.locator('[data-practice-option="D"]').click();
			assert.equal(await page.$eval(answer, el => el.textContent), "D");
			await page.locator('[data-practice-option="C"]').click();
			assert.equal(await page.$eval(answer, el => el.textContent), "C");
			assert.equal(await page.$eval(answer, el => document.activeElement === el), true);
			await page.keyboard.press("Enter");
			await page.waitForSelector(next, { visible: true });
			assert.equal(await page.$eval(next, el => el.textContent), uiLanguage === "zh" ? "下一题" : "Next problem");
			const label = await page.$eval(next, el => {
				const style = getComputedStyle(el);
				return [style.fontFamily.includes("Microsoft YaHei UI"), style.fontSize, style.fontWeight, style.letterSpacing, style.textTransform];
			});
			assert.deepEqual(label, [true, "14px", "600", "normal", "none"]);
			assert.equal(await page.$eval(editor, el => document.activeElement === el && el.textContent === ""), true);
			assert.match(await page.$eval('[data-testid="problem-card"]', el => el.textContent ?? ""), /01卷/);
			assert.equal(await page.$eval('[data-testid="problem-card"] .lh-question-text', el => getComputedStyle(el).fontSize), questionSize);
			assert.equal(await page.$eval('[data-testid="conclude-card"] .lh-prose', el => getComputedStyle(el).fontSize), proseFontSize + "px");
			assert.equal(await page.$eval(editor, el => getComputedStyle(el).fontSize), proseFontSize + "px");
			await page.waitForFunction(name => document.querySelector('[data-testid="stats-model"]')?.textContent?.includes(name), {}, id);
			await settle();
			assert.equal(await page.$eval('[data-testid="stats-thinking"] span', el => el.textContent), uiLanguage === "zh" ? "高" : "high");
			for (const width of [960, 680, 485, 1530]) {
				await page.setViewport({ width, height: 1024 });
				const failures = await page.evaluate(async () => {
					await document.fonts.ready;
					await new Promise(requestAnimationFrame);
					const boxes: DOMRect[] = [];
					return ["next-problem-button", "stats-model", "stats-thinking"].filter(name => {
						const control = document.querySelector('[data-testid="' + name + '"]')!;
						const r = control.getBoundingClientRect();
						const overlaps = boxes.some(b => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
						boxes.push(r);
						return overlaps || r.width < 12 || r.height < 12 ||
							(name === "next-problem-button" && control.scrollWidth > control.clientWidth) ||
							!control.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
					});
				});
				if (width === 680 || width === 1530) await capture(uiLanguage + "-next-" + width);
				assert.deepEqual(failures, [], uiLanguage + " practice controls at " + width);
			}
			// No focus(), click or type(selector,…) from grading through the
			// next prompt. The new contenteditable must receive the first key.
			await page.keyboard.press("Enter");
			await page.waitForSelector(answer, { visible: true });
			await page.keyboard.type("2");
			assert.equal(await page.$eval(answer, el => el.textContent), "2");
			assert.equal((await page.$$("[data-practice-option]")).length, 0);
			assert.equal(await page.evaluate(() => document.body.innerText.split("02卷").length - 1), 1);
			assert.match(await page.$eval('[data-testid="problem-card"]', el => el.textContent ?? ""), /01卷/);
			await checkDock();
			await capture(uiLanguage + "-blank");
			await page.keyboard.press("Enter");
			await page.waitForSelector(next, { visible: true });
			assert.deepEqual(inputs, ["C", "next", "2"]);
			assert.equal((await page.$$('[data-testid="problem-card"]')).length, 2);
		}
	} finally { await browser.close(); }
});
