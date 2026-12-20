import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { readPack } from "../../integrations/dsh-go-learnh/lib/pack.js";
import { readReview } from "../../integrations/dsh-go-learnh/lib/review.js";

test("portable practice: one offline document, mixed answers, private return and selective retest", {
	timeout: 90_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome and npm run desktop:dsh:phone",
}, async t => {
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", pipe: true, headless: true });
	t.after(() => browser.close());
	const page = await browser.newPage();
	page.setDefaultTimeout(7000);
	const root = dirname(resolve(process.env.LH_LEARNH_EDITOR ?? "dist/learnh-phone/LearnH-editor.html"));
	const file = resolve(root, "Agent-Lab.zh-CN.json");
	const pack = readPack(await readFile(file), file);
	assert.equal(pack.questions.length, 15);
	const external: string[] = [];
	page.on("pageerror", e => external.push(String(e)));
	page.on("console", msg => { if (msg.type() === "error") external.push(msg.text().slice(0, 200)); });
	page.on("request", r => { if (!r.url().startsWith("file:")) external.push(r.url()); });
	await page.setOfflineMode(true);
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
	await page.goto(pathToFileURL(resolve(root, "LearnH-practice.html")).href);
	const click = (sel: string) => page.locator(sel).click();
	const capture = async (name: string) => {
		const out = process.env.LH_DSH_SCREENSHOTS;
		if (out) await page.screenshot({ path: resolve(out, "practice-phone-" + name + ".png") as `${string}.png` });
	};
	const viewport = async (width: number, height = 846) => {
		await page.setViewport({ width, height });
		const spill = await page.evaluate(() => Array.from(document.querySelectorAll("html,main,nav,button,.option,.bottom"))
			.filter(el => el.clientWidth > 0 && el.scrollWidth - el.clientWidth > 2)
			.map(el => [el.nodeName, el.className, el.scrollWidth, el.clientWidth]));
		assert.deepEqual(spill, [], "no overflowing controls at " + width + " " + JSON.stringify(spill));
	};
	assert.equal(await page.$("#main .option"), null);
	await viewport(393);
	await capture("think");
	await page.locator("#answer").fill("这段理由仅留在当前页面。");
	const materials = "#switch button:nth-child(2)";
	await click(materials);
	await click("#main .spread .link");
	await page.locator("#sheet input").fill("授权");
	await click("#sheet .reading button");
	assert.match(await page.$eval("#main .reading", el => el.textContent!), /授权/);
	await capture("reading");
	await click("#switch button:first-child");
	assert.equal(await page.$eval("#answer", el => (el as HTMLTextAreaElement).value), "这段理由仅留在当前页面。");
	const expected: string[] = [];
	for (const [i, q] of pack.questions.entries()) {
		if (q.recallFirst) await click("fieldset button");
		if (i === 1) await click("#main .spread .link");
		if (i === 2) {
			await click("#main .bottom .link");
			expected.push("skipped");
		} else {
			if (q.choices) {
				const keys = q.key!;
				for (const k of keys) await click("label.option:nth-of-type(" + (k + 1) + ")");
			} else await page.locator("#answer").fill("自评答案，不应该出现在复习清单。");
			if (i === 0) {
				for (const w of [1300, 800, 760, 460, 393, 360, 320]) await viewport(w);
				await viewport(412, 910);
				await page.evaluate(() => window.scrollTo(0, 0));
				await capture("choice");
			}
			if (i === 1) {
				await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
				await viewport(1260, 940);
				await capture("multi");
				await viewport(412, 895);
			}
			await click("#submit");
			if (!q.key) {
				const grade = "#main [aria-pressed]:last-of-type";
				if (i === 5) await capture("before-grade");
				await click(grade);
				const checked = await page.$eval(grade, el => el.getAttribute("aria-pressed"));
				if (checked !== "true") await capture("missed-" + i);
				assert.equal(checked, "true", "self-assessment button " + i);
			}
			expected.push(i === 1 ? "helped" : "passed");
		}
		assert.ok(await page.$(".feedback"));
		await click("#advance");
	}
	await viewport(390);
	await capture("history");
	await click("#switch button:first-child");
	assert.equal(await page.$("ol.records"), null);
	await click("main > button.link");
	assert.ok(await page.$("ol.records"));
	await click("main section .link");
	const summary = await page.$eval("#sheet textarea", el => (el as HTMLTextAreaElement).value);
	assert.doesNotMatch(summary, /这段理由|自评答案/);
	const digest = createHash("sha256").update(JSON.stringify(pack)).digest("hex");
	assert.deepEqual(readReview(summary, digest, pack.questions.length), expected);
	await click("#sheet .close");
	await click("#main .row button.primary");
	assert.match(await page.$eval("main .meta", el => el.textContent!), /复测.*1 \/ 2/);
	await click("label.option:first-of-type");
	await click("#submit");
	await click("#advance");
	assert.match(await page.$eval("main .meta", el => el.textContent!), /复测.*2 \/ 2/);
	const importFile = async (name: string, contents: string) => {
		await page.evaluate((name, contents) => {
			const files = new DataTransfer();
			files.items.add(new File([contents], name));
			const input = document.querySelector<HTMLInputElement>("#pick")!;
			input.files = files.files;
			input.dispatchEvent(new Event("change"));
		}, name, contents);
		await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#open")?.disabled);
	};
	await page.locator("#answer").fill("尚未交卷");
	const answer = () => page.$eval("#answer", el => (el as HTMLTextAreaElement).value);
	await importFile("invalid.json", "{");
	assert.equal(await page.$eval("#sheet-title", el => el.textContent), "无法打开");
	await click("#sheet .close");
	assert.equal(await answer(), "尚未交卷");
	await importFile("copy.json", await readFile(file, "utf8"));
	assert.equal(await answer(), "尚未交卷");
	await importFile("notes.md", "# 笔记\n这是新资料");
	assert.equal(await page.$eval("#sheet-title", el => el.textContent), "打开其他文件？");
	await click("#sheet .close");
	assert.equal(await answer(), "尚未交卷");
	await importFile("lecture.txt", "课堂笔记\n<object>文章</object>");
	await click("#sheet .bottom .primary");
	assert.match(await page.$eval("main .reading", el => el.textContent!), /<object>文章<\/object>/);
	assert.equal(await page.$("main object, #answer, #switch button + button"), null);
	assert.deepEqual(external, []);
});
