import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { COOL_UI_PROMPT_VERSION } from "../../src/core/ui-effects.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const editor = '[data-testid="composer"] [contenteditable="true"]';
const answer = '[data-testid="practice-thinking-field"] [contenteditable="true"]';
const next = '[data-testid="next-problem-button"]';
const choice = "【01卷 · 单选题】\n\n若 n 为 10，执行 for(i=0; ; i++) if(i>n/3) break; 后，i 为（ ）\n\nA、5\nB、6\nC、4\nD、3";
const blank = "【02卷 · 填空题】\n\n表达式 8 / 3 的整数结果为________。";
const variants = [
	{ name: "single", statement: "### 第 1 题 · 简单·单选题\n\n大语言模型生成文本时，本质上最接近下列哪一项？\n\nA. 精确数据库查询  \nB. 下一词（token）概率预测  \nC. 符号逻辑证明  \nD. 规则引擎匹配\n\n请选择答案，并简要说明理由。",
		count: 4, clicks: ["B"], text: "B" },
	{ name: "multiple", statement: "多选题：哪些是质数？\n\n- **Ａ．** 2\n- **Ｂ．** 4\n- **Ｃ．** 7\n- **Ｄ．** 9\n\n请从 A、B、C、D 中选择。",
		count: 4, clicks: ["C", "B", "B", "A"], text: "A、C" },
	{ name: "judge", statement: "判断题：所有偶数都是合数。\nA、正确\nB、错误\n请给出判断。", count: 2, clicks: ["B"], text: "B、错误" },
	{ name: "bank", statement: "填空：循环可使用 ___ 语句。\n备选词：for、if、switch\n\n每个词限用一次。", count: 3, clicks: ["for"], text: "for" },
	{ name: "short", statement: "简答题：什么是幂等性？\n\n请举例说明。", count: 0, clicks: [], text: "Setting x to 1 twice has the same effect as once." },
	{ name: "code", statement: "代码阅读：输出几行？\n\n```python\n# A. alpha\n# B. beta\nprint(42)\n```", count: 0, clicks: [], text: "1" },
];

test("DSH new practice keeps the next keystroke, a single question and a clickable Next button", {
	timeout: 150_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	let turn = 0;
	let requestedExplanation = false;
	let verbalVerdict = false;
	let variant: typeof variants[number] | undefined;
	const fixture = await tutorFixture(t, n => {
		if (!fixture.requests[n - 1]!.tools?.some(x => x.function.name === "problem")) return "C 语言练习";
		if (variant && turn === 0) {
			turn++;
			const mode = variant.name === "single" ? "recall" : variant.name === "code" ? "composition" : "discrimination";
			return { name: "problem", input: { mode, statement: variant.statement, target: [""], modelSolution: variant.text } };
		}
		// The fixture deliberately reuses the problem tool id. Both occurrences
		// must survive in history while only the current one belongs in the dock.
		if (turn === 4 && !requestedExplanation) {
			requestedExplanation = true;
			return "请补充计算过程。";
		}
		if (turn === 4 && !verbalVerdict) {
			verbalVerdict = true;
			return "正确，你已经答对了。";
		}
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
		let holdGrading: Promise<void> | undefined;
		page.on("request", async request => {
			if (new URL(request.url()).origin !== base) return void request.abort();
			if (request.url() === base + "/api/chat" && request.method() === "POST") {
				const { input } = JSON.parse(request.postData()!);
				if (input.type === "thinking" || input.type === "next") inputs.push(input.text ?? input.type);
				if (input.type === "resume-grading") {
					inputs.push(input.type);
					await holdGrading;
				}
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
			requestedExplanation = false;
			verbalVerdict = false;
			inputs.length = 0;
			await api("/api/settings/general", { uiLanguage }, "PUT");
			await api("/api/settings/appearance", { uiEffects: { promptVersion: COOL_UI_PROMPT_VERSION }, proseFontSize, questionFontSize }, "PUT");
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
			// Moving among choices must not activate the editor or submit. In
			// the large-font case the newly focused row also has to scroll in.
			await page.focus('[data-practice-option="A"]');
			for (const [key, expected] of [["ArrowDown", "B"], ["ArrowRight", "C"],
				["ArrowDown", "D"], ["ArrowDown", "A"], ["ArrowLeft", "D"], ["ArrowUp", "C"]] as const) {
				await page.keyboard.press(key);
				assert.equal(await page.$eval('[data-practice-option][aria-checked="true"]', row =>
					row === document.activeElement && row.getAttribute("data-practice-option")), expected);
				assert.equal(await page.$eval(answer, el => el.textContent), expected);
			}
			await page.keyboard.press("Space");
			await checkDock();
			assert.deepEqual(inputs, []);
			// At 48px the last option needs to scroll into the dock. It must
			// remain reachable and selecting it must still allow a correction.
			await page.locator('[data-practice-option="D"]').click();
			assert.equal(await page.$eval(answer, el => el.textContent), "D");
			await page.locator('[data-practice-option="C"]').click();
			assert.equal(await page.$eval(answer, el => el.textContent), "C");
			assert.equal(await page.$eval(answer, el => document.activeElement === el), true);
			// A long justification in the smallest desktop window can switch
			// from scrolling the stem to scrolling the entire answer card.
			await page.setViewport({ width: 640, height: 600 });
			await checkDock();
			await page.keyboard.sendCharacter(" · " + "整数除法先取整，循环结束时检查变量。".repeat(10));
			await page.waitForFunction(() => {
				const viewport = document.querySelector("[data-dock-viewport]")!.getBoundingClientRect();
				const send = document.querySelector('[data-testid="practice-send"]')!;
				const button = send.getBoundingClientRect();
				const selection = getSelection();
				const caret = selection?.rangeCount && selection.getRangeAt(0).getBoundingClientRect();
				return caret && caret.height > 0 && caret.top >= viewport.top - 1 && caret.bottom <= viewport.bottom + 1
					&& button.bottom <= viewport.bottom + 1
					&& send.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2));
			}, { timeout: 4000 });
			await capture(uiLanguage + "-long-answer");
			await page.keyboard.down("Control");
			await page.keyboard.press("a");
			await page.keyboard.up("Control");
			await page.keyboard.sendCharacter("C");
			assert.equal(await page.$eval(answer, el => el.textContent), "C");
			await page.setViewport({ width: 1530, height: 1024 });
			await checkDock();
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
			assert.ok(await page.$eval('[data-testid="conclude-card"]', el =>
				matchMedia("(prefers-reduced-motion: reduce)").matches || getComputedStyle(el).animationName === "lh-card-enter"),
				"A newly graded answer keeps its entrance animation");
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
			const recorded = '[data-testid="practice-recorded"]';
			assert.equal(await page.$(recorded), null, "A new problem must not inherit the old receipt");
			await page.keyboard.press("Enter");
			await page.waitForSelector(recorded, { visible: true });
			assert.equal(await page.$eval(recorded, el => el.textContent), uiLanguage === "zh" ? "已提交，仍可补充" : "Submitted. You can add more.");
			assert.deepEqual(inputs, ["C", "next", "2"]);
			assert.equal(await page.$(next), null);
			await checkDock();
			await page.keyboard.type("8 / 3 = 2");
			await page.keyboard.press("Enter");
			await page.waitForFunction(() => document.body.innerText.includes("正确，你已经答对了。"));
			const resume = '[data-testid="practice-resume-grading"]';
			await page.waitForSelector(resume, { visible: true });
			assert.equal(await page.$(next), null, "a verbal verdict does not release the card");
			assert.deepEqual(inputs, ["C", "next", "2", "8 / 3 = 2"]);
			await checkDock();
			const gate = Promise.withResolvers<void>();
			holdGrading = gate.promise;
			try {
				await page.click(resume);
				await page.waitForSelector('[data-testid="practice-grading"]', { visible: true });
				assert.equal(await page.$(resume), null);
				await page.keyboard.press("Enter");
				await checkDock();
			} finally {
				gate.resolve();
				holdGrading = undefined;
			}
			await page.waitForSelector(next, { visible: true });
			assert.deepEqual(inputs, ["C", "next", "2", "8 / 3 = 2", "resume-grading"]);
			assert.equal(await page.$eval(editor, el => document.activeElement === el && el.textContent === ""), true);
			assert.equal(await page.$(recorded), null);
			assert.equal((await page.$$('[data-testid="problem-card"]')).length, 2);
			await page.reload();
			await page.waitForSelector(next, { visible: true });
			const restored = await page.$$eval('[data-testid="problem-card"], [data-testid="conclude-card"], [data-testid="thinking-card"]',
				cards => cards.map(card => getComputedStyle(card).animationName));
			assert.ok(restored.length >= 4 && restored.every(name => name === "none"),
				"Reopening saved questions, thoughts and results should not replay the entrance animation");
		}
		await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
		await api("/api/settings/appearance", { uiEffects: { promptVersion: COOL_UI_PROMPT_VERSION }, proseFontSize: 18, questionFontSize: 18 }, "PUT");
		await page.goto(base + "/chat/new?mode=practice");
		await page.waitForSelector('[data-testid="practice-props-chip"]', { visible: true });
		for (const example of variants) {
			variant = example;
			turn = 0;
			if (example === variants[0]) {
				await page.locator(editor).click();
				await page.keyboard.type("逐题练习");
			}
			await page.keyboard.press("Enter");
			await page.waitForSelector(answer, { visible: true });
			await checkDock();
			assert.equal((await page.$$("[data-practice-option]")).length, example.count, example.name);
			for (const label of example.clicks) await page.locator('[data-practice-option="' + label + '"]').click();
			if (!example.count) await page.keyboard.type(example.text);
			if (example.name === "single") {
				assert.equal(await page.evaluate(() => document.body.innerText.split("请选择答案，并简要说明理由。").length - 1), 1);
				assert.doesNotMatch(await page.$eval('[data-practice-option="D"]', el => el.textContent ?? ""), /请选/);
			}
			assert.equal(await page.$eval(answer, el => el.textContent), example.text);
			await checkDock();
			await capture(example.name);
			await page.keyboard.press("Enter");
			await page.waitForSelector(next, { visible: true });
			assert.equal(inputs.at(-1), example.text);
			const modes: Record<string, string> = { single: "知识回忆", multiple: "概念辨析", code: "综合运用" };
			const expectedMode = modes[example.name];
			if (expectedMode) {
				const toggle = (await page.$$('[data-testid="metadata-toggle"]')).at(-1)!;
				await settle();
				// Metadata closes on any scroll. Wait for the transcript to
				// finish following the newly graded answer before clicking it.
				await toggle.evaluate(async el => {
					el.scrollIntoView({ block: "center", behavior: "instant" });
					let top = el.getBoundingClientRect().top, stable = performance.now();
					const deadline = stable + 4000;
					while (performance.now() - stable < 250 && performance.now() < deadline) {
						await new Promise(requestAnimationFrame);
						const current = el.getBoundingClientRect().top;
						if (current !== top) { top = current; stable = performance.now(); }
					}
				});
				await toggle.click();
				const details = '[data-testid="metadata-box"]';
				await page.waitForSelector(details, { visible: true });
				const content = await page.$eval(details, el => el.textContent ?? "");
				assert.ok(content.includes(expectedMode) && content.includes("按课程记录，未关联图谱节点"), content);
				if (example.name === "single") await capture("details");
				await toggle.click();
				await page.focus(editor);
			}
			t.diagnostic("Submitted " + example.name);
		}
	} finally { await browser.close(); }
});
