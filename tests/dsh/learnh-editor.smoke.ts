import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readPack } from "../../integrations/dsh-go-learnh/lib/pack.js";
import { reviewList } from "../../integrations/dsh-go-learnh/lib/panel.js";
import { fresh, submit } from "../../integrations/dsh-go-learnh/lib/practice.js";
import { examXml, wordArchive } from "./learnh-word-fixture.ts";

test("LearnH single-file editor works offline in real Chrome and round-trips a study pack", {
	timeout: 85_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome and npm run desktop:dsh:phone",
}, async t => {
	const { default: puppeteer } = await import("puppeteer-core");
	const root = await mkdtemp(resolve(tmpdir(), "learnh-editor-"));
	t.after(() => rm(root, { recursive: true, maxRetries: 4, force: true }));
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, pipe: true,
		defaultViewport: { width: 1480, height: 952 } });
	t.after(() => browser.close());
	const page = await browser.newPage();
	const cdp = await page.createCDPSession();
	await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: root });
	const violations: string[] = [];
	page.on("pageerror", e => violations.push(String(e)));
	page.on("console", e => { if (e.type() === "error") violations.push(e.text().slice(0, 220)); });
	await page.setRequestInterception(true);
	page.on("request", r => {
		if (/^(file|blob):/.test(r.url())) return void r.continue();
		violations.push(r.url().slice(0, 150));
		void r.abort();
	});
	page.setDefaultTimeout(5000);
	const capture = async (name: string) => {
		const out = process.env.LH_DSH_SCREENSHOTS;
		if (!out) return;
		await mkdir(out, { recursive: true });
		await page.screenshot({ path: resolve(out, "editor-" + name + ".png") as `${string}.png` });
	};
	const click = (s: string) => page.locator(s).click();
	const fill = (s: string, text: string) => page.locator(s).fill(text);
	const filename = resolve(root, "LearnH-复习原题.json");
	const upload = async (id: string, file: string) => {
		const element = await (await page.$(id))!.toElement("input");
		await element.uploadFile(file);
	};
	await page.goto(pathToFileURL(resolve(process.env.LH_LEARNH_EDITOR ?? "dist/learnh-phone/LearnH-editor.html")).href);
	assert.deepEqual(violations, [] as string[]);
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 0, "demo items must not enter a new import");
	await capture("start");
	await click("#loadSample");
	await page.waitForSelector("#qList button[aria-current=true]");
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 5);
	await capture("sample");
	await click("#phone button.primary");
	await click("#phone .option:nth-of-type(2)");
	await click("#phone button.primary");
	assert.match(await page.$eval(".feedback", p => p.textContent!), /独立通过/);
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
	await capture("checked");
	for (const w of [1280, 1024, 960, 830, 715, 430, 360]) {
		await page.setViewport({ width: w, height: 800 });
		const status = await page.evaluate(() => {
			const root = document.documentElement;
			const spills = Array.from(document.querySelectorAll("nav, #edit, #phone, .sidebar, .top, .tools, button, .field"))
				.filter(e => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 2).map(e => [e.id || e.className, e.scrollWidth, e.clientWidth]);
			return { spills, width: root.scrollWidth, client: root.clientWidth };
		});
		assert.equal(status.width, status.client, "document horizontal overflow at " + w);
		assert.deepEqual(status.spills, [], "content overflow at " + w + " · " + JSON.stringify(status.spills));
	}
	await page.setViewport({ width: 1270, height: 820 });
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
	await click("#new");
	await fill("#deck", "复习原题");
	await click("#batch");
	const plain = "单选题\n处理超时重试，怎样降低重复执行风险？\nA. 变更所有键\nB. 保持原业务键\n答案：B\n---\n代码题\n~~~xml\n<script>alert(1)</script>\n~~~\n参考答案：原样显示";
	await fill("#pasted", plain);
	await click("#actions button:nth-child(2)");
	await page.waitForSelector("#actions button.primary:enabled");
	await capture("import");
	await click("#actions button.primary");
	await page.waitForSelector("#qList button:nth-child(2)");
	await click("#qList button:nth-child(2)");
	assert.equal((await page.$$("#phone script")).length, 0);
	assert.match(await page.$eval("#phone", el => el.textContent!), /alert\(1\)/);
	await click("#qList button:first-child");
	await click("#recall");
	const md = resolve(root, "提纲.md");
	await writeFile(md, "保留\n\n原文\n" + "中文字符".repeat(400));
	await upload("#readings", md);
	await page.waitForSelector("#materialText");
	assert.match(await page.$eval("#phone", el => el.textContent!), /第 1 \/ 2 页/);
	await click("#phone button.primary");
	assert.match(await page.$eval("#phone", el => el.textContent!), /第 2 \/ 2 页/);
	await page.keyboard.down("Control");
	await page.keyboard.press("KeyS");
	await page.keyboard.up("Control");
	for (let i = 0; i < 80; i++) {
		if (await readFile(filename).catch(() => null)) break;
		await wait(60);
	}
	const pack = readPack(await readFile(filename), filename);
	assert.equal(pack.questions.length, 2);
	assert.equal(pack.questions[0]!.recallFirst, true);
	assert.deepEqual(pack.questions[0]!.key, [1]);
	assert.equal(pack.questions[1]!.solution, "原样显示");
	assert.equal(pack.materials[0]!.text, await readFile(md, "utf8"));
	await click("#practice");
	await click("#actions button.primary");
	const playable = filename.replace(/\.json$/, ".html");
	for (let i = 0; i < 80 && !await readFile(playable).catch(() => null); i++) await wait(60);
	const phone = await browser.newPage();
	phone.on("pageerror", e => violations.push(String(e)));
	phone.on("request", r => { if (!r.url().startsWith("file:")) violations.push(r.url()); });
	await phone.setOfflineMode(true);
	await phone.setViewport({ width: 375, height: 745 });
	await phone.goto(pathToFileURL(playable).href);
	assert.deepEqual(await phone.$eval("#payload", el => JSON.parse(el.textContent!)), pack);
	await phone.locator("#main fieldset button").click();
	await phone.locator("#main label.option:nth-of-type(2)").click();
	await phone.locator("#submit").click();
	assert.match(await phone.$eval("#main .feedback", el => el.textContent!), /独立完成/);
	await phone.locator("#advance").click();
	assert.equal((await phone.$$("#main script")).length, 0);
	assert.match(await phone.$eval("#main pre", el => el.textContent!), /<script>alert\(1\)<\/script>/);
	await phone.close();
	await click("#new");
	await upload("#packFile", playable);
	await page.waitForSelector("#qList button:nth-child(2)");
	assert.equal(await page.$eval("#deck", el => (el as HTMLInputElement).value), pack.title);
	await click("#new");
	await upload("#packFile", filename);
	await page.waitForSelector("#qList button:nth-child(2)");
	const progress = fresh(pack);
	submit(progress, pack, { selected: [0], text: "不会传到电脑" });
	const review = reviewList(pack, progress, "zh-CN");
	assert.doesNotMatch(review, /不会传到电脑/);
	await click("#review");
	await fill("#reviewText", review);
	await click("#actions button:nth-child(2)");
	await page.waitForSelector("#actions button.primary:enabled");
	await capture("review");
	const listFile = resolve(root, "LearnH-review.txt");
	const listPicker = await (await page.$("#review-file"))!.toElement("input");
	await writeFile(listFile, review + "\n" + review);
	await listPicker.uploadFile(listFile);
	await page.waitForFunction(() => document.querySelector("#dialogbody [role=alert]")?.textContent?.includes("完整清单"));
	assert.equal(await page.$("#actions button.primary:enabled"), null);
	await writeFile(listFile, review);
	await listPicker.uploadFile(listFile);
	await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("#reviewText")?.value.startsWith("LearnH-1 "));
	await click("#actions button:nth-child(2)");
	await page.waitForSelector("#actions button.primary:enabled");
	await click("#actions button.primary");
	const retry = resolve(root, "LearnH-复习原题-复测.json");
	for (let i = 0; i < 80; i++) {
		if (await readFile(retry).catch(() => null)) break;
		await wait(60);
	}
	const result = readPack(await readFile(retry), retry);
	assert.deepEqual(result.questions, [pack.questions[0]]);
	assert.deepEqual(result.materials, pack.materials);
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 2);
	await click("#addQ");
	await click("#save");
	await page.waitForSelector("dialog[open]");
	assert.match(await page.$eval("#dialogbody", el => el.textContent!), /第 3 项/);
	await page.keyboard.press("Escape");
	await fill("#prompt", "多次重试可能有什么后果？");
	await click('button[data-kind="multiple"]');
	await fill("textarea[aria-label='选项 A']", "重复扣费");
	await fill("textarea[aria-label='选项 B']", "负载放大");
	await click('input[name=key]');
	await click("#new");
	await page.waitForSelector("dialog[open]");
	await click("#actions button:first-child");
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 3);

	// A failed or cancelled local import must leave the current editor intact.
	const word = resolve(root, "example.docx");
	for (const source of [examXml("<w:drawing/>"), examXml("<w:tbl/>"), "<!DOCTYPE ignored>" + examXml()]) {
		await writeFile(word, wordArchive(source));
		await upload("#paperFile", word);
		await page.waitForFunction(() => document.querySelector("#dialogTitle")!.textContent === "未导入试卷");
		await page.keyboard.press("Escape");
		assert.equal(await page.$$eval("#qList button", rows => rows.length), 3);
	}
	await writeFile(word, wordArchive(examXml()));
	await upload("#paperFile", word);
	await page.waitForSelector(".paperEntry");
	await page.select('.paperPicker select[aria-label="筛选题型"]', "判断题");
	await click(".paperTools button");
	await page.select('.paperPicker select[aria-label="筛选题型"]', "");
	assert.equal(await page.$$eval(".paperEntry input:checked", rows => rows.length), 1);
	await page.keyboard.press("Escape");
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 3);
	await click("#new");
	await click("#actions .primary");
	await page.setViewport({ width: 1310, height: 839 });
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
	await upload("#paperFile", word);
	await page.waitForSelector(".paperEntry");
	assert.equal(await page.$$eval(".paperEntry", rows => rows.length), 5);
	const checkAll = '.paperPicker input[aria-label="全选本组"]';
	const checkFlagged = '.paperPicker input[aria-label="只看需核对"]';
	const useKeys = '.paperPicker input[aria-label="按原卷答案核对"]';
	const switchPaper = '.paperPicker select[aria-label="选择试卷"]';
	const filter = '.paperPicker select[aria-label="筛选题型"]';
	await click(".paperEntry summary");
	await capture("paper-review");
	await click(".paperEntry summary");
	await click(checkFlagged);
	assert.equal(await page.$$eval(".paperEntry", rows => rows.length), 1);
	await click(checkAll);
	await click(checkFlagged);
	await page.select(filter, "简答题");
	assert.equal(await page.$$eval(".paperEntry input:checked", rows => rows.length), 1);
	await page.select(filter, "");
	assert.equal(await page.$$eval(".paperEntry input:checked", rows => rows.length), 4);
	await click(useKeys);
	await page.select(switchPaper, "1");
	assert.equal(await page.$$eval(".paperEntry input:checked", rows => rows.length), 2);
	assert.equal(await page.$eval(useKeys, el => (el as HTMLInputElement).checked), false);
	await page.select(switchPaper, "0");
	assert.equal(await page.$$eval(".paperEntry input:checked", rows => rows.length), 4);
	for (const width of [360, 430, 640, 960]) {
		await page.setViewport({ width, height: width === 640 ? 414 : 800 });
		assert.equal(await page.evaluate(() => {
			const dialog = document.querySelector("dialog")!;
			return dialog.scrollWidth > dialog.clientWidth + 1 ||
				document.querySelector("#dialogbody")!.scrollWidth > document.querySelector("#dialogbody")!.clientWidth + 1;
		}), false, "paper dialog overflow at " + width);
		if (width === 360) await capture("paper-narrow");
	}
	await click("#actions .primary");
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 4);
	assert.equal(await page.$eval("#deck", el => (el as HTMLInputElement).value), "数据结构期末试卷 A");
	await click("#save");
	const savedPaper = resolve(root, "LearnH-数据结构期末试卷-A.json");
	for (let i = 0; i < 80 && !await readFile(savedPaper).catch(() => null); i++) await wait(60);
	const questions = readPack(await readFile(savedPaper), savedPaper).questions;
	assert.equal(questions.length, 4);
	assert.equal(questions[0]!.key, undefined);
	assert.match(questions[0]!.solution!, /未核对.*C/);
	await upload("#paperFile", word);
	await page.waitForSelector(".paperEntry");
	await page.select(switchPaper, "1");
	await click(useKeys);
	await click("#actions .primary");
	assert.equal(await page.$$eval("#qList button", rows => rows.length), 6);
	assert.equal(await page.$eval("#deck", el => (el as HTMLInputElement).value), "数据结构期末试卷 A");
	assert.equal(await page.$$eval("input[name=key]:checked", rows => rows.length), 2);
	const lecture = resolve(root, "课堂笔记.docx");
	await writeFile(lecture, wordArchive(examXml(
		"<w:t>模拟</w:t><w:t>队列</w:t><w:br/><w:t>&lt;script&gt;literal&lt;/script&gt;</w:t><w:tab/><w:t>长度</w:t>",
	)));
	await upload("#readings", lecture);
	await page.waitForSelector("#materialText");
	assert.equal(await page.$eval("#materialText", el => (el as HTMLTextAreaElement).value), "模拟队列\n<script>literal</script>\t长度");
	assert.equal(await page.$eval("#materialTitle", el => (el as HTMLInputElement).value), "课堂笔记");
	assert.equal(await page.$$eval("#mList button", rows => rows.length), 1);
	assert.deepEqual(violations, []);
});
