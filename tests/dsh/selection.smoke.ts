import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { COOL_UI_PROMPT_VERSION } from "../../src/core/ui-effects.ts";
import { desktopFixture, waitForCourseSpace } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("packaged DSH · selection after side conversation drags, resizes and Escape", {
	timeout: 90_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const fixture = await tutorFixture(t, () => assert.fail("Selecting text must not invoke a model"));
	const { base, data, headers, api, select } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "试学资料");
	await mkdir(folder);
	const root = await realpath(folder);
	const { id: space } = await select(root);
	const provider = "local-practice", model = "fixture-mixed";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "Local", api: "openai-completions",
		models: [model], baseURL: fixture.endpoint, key: "local-fixture" });
	const slot = { model: { provider, id: model } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	await api("/api/settings/appearance", { uiEffects: { promptVersion: COOL_UI_PROMPT_VERSION } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "重试次数与幂等键", kind: "teach", workspace: { space, mode: "learn" } })).json();
	const path = resolve(data, "chats", id + ".json");
	const table = "| 次数 | 概率 |\n| :--- | ---: |\n| $n=2$ | $p^2$ |";
	const messages = Array.from({ length: 7 }, (_, i) => [
		{ role: "user", id: "q" + i, content: [{ type: "text", text: "支付超时后，应该怎么处理？" }], timestamp: 1000 + i * 2 },
		{ ...fauxAssistantMessage("若订单已成功，重试时不应重复扣款。\n\n将原始单号作为 **幂等键**，只记录一次成功结果。" +
			(i === 6 ? "\n\n" + table : "")), id: "a" + i, timestamp: 1001 + i * 2 },
	]).flat();
	await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), messages }));

	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1152, height: 775 } });
	t.after(() => browser.close());
	const page = await browser.newPage();
	// Replace both clipboard paths in this synthetic page before any copy.
	await page.evaluateOnNewDocument(`{
		const writes = [];
		Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { writes.push(text) }, writes } });
		Object.defineProperty(document, "execCommand", { value: () => false });
	}`);
	await page.setRequestInterception(true);
	page.on("request", request => new URL(request.url()).origin === base
		? request.continue({ headers: { ...request.headers(), ...headers } }) : request.abort());
	await page.goto(base + "/chat/" + id);
	await waitForCourseSpace(page, root);
	const entry = '[data-testid="side-conversation-button"]';
	const popover = '[data-testid="side-thread-popover"]';
	const toolbar = '[data-testid="selection-toolbar"]';
	await page.waitForSelector(entry);
	await page.evaluate(s => [...document.querySelectorAll<HTMLElement>(s)].at(-2)!.click(), entry);
	await page.waitForSelector(popover + ' textarea:focus');
	await page.type(popover + " textarea", "What if the first request timed out?");
	await page.waitForFunction(() => [...document.querySelectorAll("[data-dock-viewport]")].every(el =>
		el.getAnimations({ subtree: true }).every(a => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity)));
	const mark = await page.evaluate(() => {
		const node = [...document.querySelectorAll("strong")].filter(n => n.textContent === "幂等键").at(-2)!;
		node.dataset.marker = "lesson-selection";
		const { right, bottom } = node.getBoundingClientRect();
		return { right, bottom };
	});
	const rect = async (selector: string) => page.$eval(selector, el => {
		const { x, y, width, height } = el.getBoundingClientRect();
		return { x, y, width, height };
	});
	const drag = async (selector: string, dx: number, dy: number) => {
		const { x, y, width, height } = await rect(selector);
		await page.mouse.move(x + width / 2, y + height / 2);
		await page.mouse.down();
		await page.mouse.move(x + width / 2 + dx, y + height / 2 + dy, { steps: 6 });
		await page.mouse.up();
		await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	};
	const start = await rect(popover);
	await drag('[data-testid="side-thread-header"]', mark.right - start.x - 24, mark.bottom - start.y - 25);
	const moved = await rect(popover);
	assert.ok(Math.abs(moved.x - mark.right + 24) < 2);
	await drag('[data-testid="side-thread-resize-e"]', 32, 0);
	const resized = await rect(popover);
	assert.ok(resized.width > moved.width + 28, JSON.stringify({ start, moved, resized, mark }));

	// No keydown or mouseup to repair a pointer left stuck by preventDefault.
	await page.evaluate(() => {
		const range = document.createRange();
		range.selectNodeContents(document.querySelector('[data-marker="lesson-selection"]')!);
		getSelection()!.removeAllRanges();
		getSelection()!.addRange(range);
	});
	await page.waitForSelector(toolbar, { visible: true });
	const hit = await page.$eval(toolbar, el => {
		const { x, y, width, height } = el.getBoundingClientRect();
		return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
	});
	assert.ok(hit);
	assert.deepEqual((await page.$$eval(toolbar + " button", nodes => nodes.map(n => n.textContent))).slice(0, 2), ["引用", "提问"]);
	await page.keyboard.press("Escape");
	await page.waitForSelector(toolbar, { hidden: true });
	assert.equal(await page.$eval(popover + " textarea", el => (el as HTMLTextAreaElement).value), "What if the first request timed out?");
	const writes = () => page.evaluate(() => Reflect.get(navigator.clipboard, "writes") as string[]);
	assert.deepEqual(await writes(), []);
	await page.evaluate(() => {
		const range = document.createRange();
		range.selectNodeContents(document.querySelector("table[data-selection-markdown] th")!);
		getSelection()!.removeAllRanges();
		getSelection()!.addRange(range);
	});
	const copy = '[data-testid="copy-selection-markdown"]';
	await page.waitForSelector(copy, { visible: true });
	assert.equal(await page.$eval(copy, el => el.textContent), "复制整表 Markdown");
	await page.click(copy);
	assert.deepEqual(await writes(), [table]);
	// A stale control may not copy or fall back to a previous selection.
	await page.evaluate(selector => {
		const old = document.querySelector<HTMLButtonElement>(selector)!;
		getSelection()!.removeAllRanges();
		old.click();
	}, copy);
	await page.waitForSelector(toolbar, { hidden: true });
	assert.deepEqual(await writes(), [table]);
	assert.equal(fixture.requests.length, 0);
});
