/** A synthetic workspace. Moving a course must only change source organization. */
import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("sidebar folder picker selects nested matches, recovers failures and moves back to the top", {
	timeout: 90_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const fixture = await tutorFixture(t, () => assert.fail("organizing folders must not start a turn"));
	const { base, headers, api, select, data } = await desktopFixture(t, fixture);
	const dir = resolve(fixture.home, "期末整理");
	await mkdir(dir);
	await select(await realpath(dir));
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "folders-fixture";
	await api("/api/dsh-providers", { action: "add", provider, name: "Local", api: "openai-completions",
		models: ["tutor"], baseURL: fixture.endpoint, key: "local-fixture", revision });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	const { id } = await (await api("/api/chats", { title: "离散概率分布与条件期望" })).json();
	const saved = () => readFile(resolve(data, "chats", id + ".json"), "utf8");
	const original = await saved();
	const source = "/api/graph/sources";
	const folder = async (name: string, parentId: string | null = null): Promise<string> =>
		(await (await api(source, { action: "create-folder", name, parentId })).json()).createdFolderId;
	const placement = async () => (await (await api(source)).json()).organization.placements[id]?.folderId ?? null;
	const parent = await folder("概率论");
	const dest = await folder("考前复习", await folder("第四章", parent));
	await folder("考前复习", await folder("线性代数"));
	await folder("期末试卷");
	await folder("Stage ".repeat(18) + "最后一章");
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1130, height: 790 } });
	t.after(() => browser.close());
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(String(error)));
	page.setDefaultTimeout(12_000);
	let attempts = 0;
	await page.setRequestInterception(true);
	page.on("request", request => {
		if (new URL(request.url()).origin !== base) return void request.abort();
		if (request.url() === base + source && request.method() === "POST" && ++attempts === 1)
			return void request.respond({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Folder unavailable." }) });
		void request.continue({ headers: { ...request.headers(), ...headers } });
	});
	const row = '[data-session-id="' + id + '"]';
	const dialog = '[data-testid=move-session-dialog]';
	const field = '[data-testid=move-session-search]';
	const target = '[data-folder-target="' + dest + '"]';
	const top = '[data-folder-target=""]';
	const open = async () => {
		await page.waitForSelector(row, { visible: true });
		await page.click(row, { button: "right" });
		await page.locator("[data-testid=ctx-move]").click();
		await page.waitForFunction(s => !!document.activeElement && document.activeElement === document.querySelector(s), {}, field);
		await page.$eval(dialog, el => Promise.all(el.getAnimations().map(a => a.finished)).then(() => undefined));
	};
	const shot = async (tag: string) => {
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "folders-" + tag + ".png") as `${string}.png` });
	};
	await page.goto(base + "/");
	await page.waitForSelector('[data-testid="sidebar-folder-branch-' + parent + '"]');
	await open();
	assert.ok(await page.$(top + ":disabled"));
	await shot("all");
	await page.keyboard.sendCharacter("概率 复习");
	await page.waitForFunction(() => document.querySelectorAll("[data-folder-target]").length === 1);
	await page.keyboard.press("ArrowDown");
	assert.ok(await page.$eval(target, node => node === document.activeElement));
	await shot("filter");
	await page.keyboard.press("Enter");
	await page.waitForFunction(s => document.querySelector(s)?.textContent?.includes("移动失败"), {}, dialog);
	assert.equal(await placement(), null);
	assert.equal(await page.$eval(field, el => (el as HTMLInputElement).value), "概率 复习");
	await page.locator(target).click();
	await page.waitForSelector(dialog, { hidden: true });
	await page.waitForSelector('[data-testid="sidebar-folder-branch-' + dest + '"] ' + row, { visible: true });
	assert.equal(await placement(), dest);
	await page.setViewport({ width: 640, height: 600 });
	await open();
	assert.ok(await page.$(target + ":disabled"));
	assert.ok(await page.$eval(dialog, el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1));
	await shot("picker");
	await page.keyboard.press("Escape");
	await page.waitForSelector(dialog, { hidden: true });
	assert.equal(attempts, 2);
	await open();
	await page.locator(top).click();
	await page.waitForSelector(dialog, { hidden: true });
	assert.equal(await placement(), null);
	assert.equal(attempts, 3);
	assert.equal(await saved(), original);
	assert.deepEqual(errors, []);
});
