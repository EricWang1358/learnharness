import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { launch as launchBrowser, type ElementHandle, type Page } from "puppeteer-core";
import { localize, type UiLanguage } from "../../components/ui-messages.ts";
import { host, prepareIsolatedApp } from "../fixtures/windows-private-beta-native-markdown/app.ts";
import { nativeFixture } from "../fixtures/windows-private-beta-native-markdown/worker.mjs";
import { feedback, model, note, noteName, plan, q1, secondFeedback, transfer } from "./tree-lesson.ts";

const chrome = process.env.LH_TEST_WINDOWS_CHROME;
const serverCopy = process.env.LH_TEST_PRODUCT_SERVER_COPY;
const built = serverCopy ? join(serverCopy, "standalone") : process.env.LH_TEST_STANDALONE;
const shots = process.env.LH_TEST_LESSON_SCREENSHOTS;
const { privateBetaClassroomApiAllowed } = createRequire(import.meta.url)("../../electron/windows-private-beta.cjs");

async function localPort() {
	const server = createServer();
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>(resolve => server.close(() => resolve()));
	return address.port;
}

async function screenshot(page: Page, name: string) {
	if (!shots) return;
	await mkdir(shots, { recursive: true });
	await page.evaluate(async () => { await document.fonts.ready; });
	await page.screenshot({ path: join(shots, name + ".png") as `${string}.png` });
}

async function waitForSidebar(page: Page, open: boolean) {
	// A media-query change can hide the sidebar before React handles the
	// resize. Wait for the product drawer itself and the end of its motion.
	await page.waitForFunction(expected => {
		const drawer = document.querySelector("aside.sidebar-motion");
		if (drawer?.getAttribute("aria-hidden") !== String(!expected) ||
			drawer.getAnimations().some(animation => animation.playState === "running")) return false;
		return expected ? drawer.clientWidth >= 280 : drawer.clientWidth === 0;
	}, {}, open);
	await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function clickText(page: Page, selector: string, label: string) {
	const handle = await page.waitForFunction((query, text) => Array.from(document.querySelectorAll<HTMLElement>(query))
		.find(node => node.innerText.includes(text) && !node.matches(":disabled") && node.getClientRects().length > 0), {}, selector, label);
	const element = handle.asElement() as ElementHandle<HTMLElement> | null;
	assert.ok(element);
	try { await element.asLocator().click(); }
	finally { await handle.dispose(); }
}

// This checks the compiled Next.js UI on a disposable test origin. It does
// not load Electron, operate any user profile or claim desktop acceptance.
const options = { skip: !nativeFixture || !chrome || !built || process.version !== "v26.15.0", timeout: 165_000 };
test("Windows standalone classroom renders one lesson through the original question and save controls", options,
	t => exerciseLesson(t, "zh"));
test("Windows standalone classroom in English reveals a check after the passage and saves the original note", options,
	t => exerciseLesson(t, "en"));

async function exerciseLesson(t: TestContext, language: UiLanguage) {
	const passage = language === "en" ? "计算树高时沿最长路径数边，不要把起点也算成一条边。" : undefined;
	const app = await prepareIsolatedApp(t, serverCopy, passage);
	const shot = (page: Page, name: string) => screenshot(page, language === "en" ? "en-" + name : name);
	if (language === "en") {
		const root = join(app.profile.root, "data");
		await mkdir(root, { recursive: true });
		await writeFile(join(root, "settings.json"), JSON.stringify({ general: { uiLanguage: language } }), { flag: "wx" });
	}
	for (const entry of await readdir(resolve(built!), { withFileTypes: true })) {
		const src = join(resolve(built!), entry.name), target = join(app.standalone, entry.name);
		if (entry.isDirectory()) await symlink(src, target, "junction");
		else if (entry.isFile()) await copyFile(src, target);
	}
	const port = await localPort();
	const origin = "http://" + host + ":" + port;
	const { child, ended, ready } = app.launch(port);
	let phase = "start";
	try {
		await Promise.race([ready, ended.then(() => { throw new Error("Standalone child closed before ready"); })]);
		const browser = await launchBrowser({ executablePath: chrome!, userDataDir: join(app.profile.parent, "test-chrome"),
			headless: true, args: ["--disable-background-networking", "--no-first-run"], defaultViewport: { width: 1360, height: 880 } });
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(22_000);
			const failures: string[] = [], actions: string[] = [];
			const start = performance.now();
			let original = false;
			page.on("pageerror", error => failures.push(error instanceof Error ? error.name : "pageerror"));
			await page.setRequestInterception(true);
			page.on("request", request => {
				const url = new URL(request.url());
				if (url.origin !== origin) {
					if (url.protocol === "data:" || url.protocol === "blob:") return void request.continue();
					failures.push("external request");
					return void request.abort();
				}
				if (url.pathname === "/__fixture__") {
					return void request.respond({ status: 200, contentType: "text/html", body: '<link rel="icon" href="data:,"><a href="/chat/new">Lesson</a>' });
				}
				// Exercise the shell's pure request policy on every observed API
				// call. Do not start Electron or pass a test-only API exception.
				if (url.pathname.startsWith("/api/") && !privateBetaClassroomApiAllowed(origin,
					{ url: request.url(), method: request.method() }, true)) {
					failures.push("outside classroom policy " + url.pathname);
					return void request.abort();
				}
				if (url.pathname === "/api/chat" && request.method() === "POST") {
					actions.push(JSON.parse(request.postData() ?? "{}").input?.type);
				}
				// Only the synthetic child created by this test receives its own
				// random launch value. Never expose it to the page or log headers.
				void request.continue({ headers: { ...request.headers(), "x-learnharness-desktop": app.secret } });
			});
			page.on("response", response => {
				const url = new URL(response.url());
				if (url.pathname === "/api/dsh-model/selection") t.diagnostic("DSH picker HTTP " + response.status() + " at " + Math.round(performance.now() - start) + " ms");
				const unconfigured = phase === "unconfigured" && response.status() === 503 &&
					url.pathname === "/api/chats" && response.request().method() === "POST";
				if (response.status() >= 400 && !unconfigured && !(response.status() === 503 && url.pathname === "/api/dsh-model")) {
					failures.push(response.status() + " " + url.pathname);
				}
				if (url.searchParams.get("view") === "markdown" && response.headers()["x-learnharness-note"] === "original") original = true;
			});
			const hasText = (text: string) => page.waitForFunction(want => document.body.innerText.includes(want), {}, text);
			const submit = async (label: string) => {
				await clickText(page, '[data-testid="question-dock"] [data-kbdrow]', label);
				await page.locator('[data-testid="question-dock"] button[type="submit"]:not(:disabled)').click();
			};
			try {
				phase = "draft";
				await page.goto(origin + "/__fixture__");
				await Promise.all([page.waitForNavigation(), page.click("a")]);
				// The isolated profile uses the product's UI language, independently of Chrome.
				// Only localize controls. Model IDs, lesson content and persisted text stay literal.
				const lang = await page.evaluate(() => document.documentElement.lang);
				assert.equal(lang, language === "zh" ? "zh-CN" : "en");
				const uiText = (text: string) => localize(text, language);
				const aria = (text: string) => `[aria-label=${JSON.stringify(uiText(text))}]`;
				const clickButton = (text: string) => clickText(page, "button", uiText(text));
				const picker = aria("DSH model");
				await page.waitForSelector(picker + ":not(:disabled)");
				const field = '[data-testid="composer"] [role="textbox"]';
				await page.locator(field).click();
				const opening = "二叉树入门 · 先诊断我的理解";
				await page.keyboard.sendCharacter(opening);
				await hasText(opening);
				await shot(page, "01-draft");
				await page.setViewport({ width: 800, height: 720 });
				phase = "open sidebar";
				await waitForSidebar(page, false);
				await page.click(aria("Open sidebar") + '[aria-hidden="false"]');
				await waitForSidebar(page, true);
				await shot(page, "01-sidebar");
				phase = "close sidebar";
				await page.click('aside[aria-hidden="false"] ' + aria("Close sidebar"));
				await waitForSidebar(page, false);
				assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
				await shot(page, "01-narrow");
				await page.setViewport({ width: 1360, height: 880 });
				await waitForSidebar(page, true);
				phase = "model";
				await page.click(picker);
				await page.waitForSelector('[data-testid="model-option-tutor"]');
				await shot(page, "02-model");
				phase = "unconfigured";
				await page.keyboard.press("Escape");
				await page.waitForSelector('[data-testid="dsh-model-menu"]', { hidden: true });
				const rejected = page.waitForResponse(r =>
					new URL(r.url()).pathname === "/api/chats" && r.request().method() === "POST");
				await page.locator(aria("Send") + ":not(:disabled)").click();
				const missing = await rejected;
				assert.equal(missing.status(), 503);
				assert.equal((await missing.json()).code, "dsh_native_settings_required");
				const required = '[data-testid="dsh-native-settings-required"]';
				await page.waitForSelector(required, { visible: true });
				assert.equal(new URL(page.url()).pathname, "/chat/new");
				assert.ok(await page.$eval(field, (node, text) => node.textContent?.includes(text), opening));
				assert.equal(app.requests.length, 0);
				phase = "reasoning effort";
				await page.click(picker);
				await page.waitForSelector('[data-testid="model-option-deepseek-flash"]');
				await page.click('[data-testid="model-option-deepseek-flash"]');
				await page.waitForSelector('[data-testid="thinking-option-low"]');
				assert.deepEqual(await page.$$eval('[data-testid^="thinking-option-"]', nodes =>
					nodes.map(node => node.querySelector("span")?.textContent)), ["off", "low", "high", "max"].map(uiText));
				await page.click('[data-testid="thinking-option-low"]');
				await page.waitForSelector('[data-testid="thinking-option-low"][aria-pressed="true"]');
				assert.equal((await page.$$('[data-testid^="thinking-option-"][aria-pressed="true"]')).length, 1);
				await clickButton("Save model");
				await hasText("deepseek-official / deepseek-flash (low)");
				await page.waitForSelector(required, { hidden: true });
				assert.ok(await page.$eval(field, (node, text) => node.textContent?.includes(text), opening));
				assert.equal(app.requests.length, 0);
				phase = "reopen saved effort";
				await page.click(picker);
				await page.locator('[data-testid="model-option-deepseek-flash"]').click();
				await page.waitForSelector('[data-testid="thinking-option-low"][aria-pressed="true"]');
				await shot(page, "02-thinking");
				await page.click('[data-testid="thinking-option-max"]');
				await clickButton("Cancel");
				await page.waitForSelector('[data-testid="dsh-model-menu"]', { hidden: true });
				await page.click(aria("Refresh"));
				await hasText("deepseek-official / deepseek-flash (low)");
				phase = "local classroom model";
				await page.click(picker);
				await page.waitForSelector('[data-testid="model-option-tutor"]');
				await page.click('[data-testid="model-option-tutor"]');
				await clickButton("Save model");
				await hasText(model.provider + " / " + model.model);
				assert.ok(await page.$eval(field, (node, text) => node.textContent?.includes(text), opening));
				assert.equal(app.requests.length, 0);
				phase = "diagnosis";
				await page.locator(aria("Send") + ":not(:disabled)").click();
				await hasText(q1.question);
				const lesson = new URL(page.url()).pathname;
				assert.match(lesson, /^\/chat\/chat_[a-z0-9]+_[a-f0-9]{8}$/u);
				const file = join(app.profile.workspace, lesson.slice(6), noteName);
				await shot(page, "03-diagnosis");
				phase = "first answer";
				await submit(q1.options[1]!.label);
				await hasText(feedback);
				const reveal = '[data-testid="teach-check-reveal"]';
				const noPassage = '[data-testid="missing-passage"]';
				if (passage) {
					await hasText(passage);
					await page.waitForSelector(reveal, { visible: true });
					assert.equal((await page.$$(noPassage)).length, 0);
				} else {
					await page.waitForSelector(noPassage, { visible: true });
					assert.equal(await page.$eval(noPassage, node => node.textContent),
						uiText("This check has no accompanying explanation. You can answer directly."));
					await page.waitForSelector('[data-testid="question-dock"] [data-kbdrow]', { visible: true });
					assert.equal((await page.$$(reveal)).length, 0);
				}
				assert.equal(app.requests.length, 3);
				assert.equal(await page.evaluate(text => document.body.innerText.split(text).length - 1, feedback), 1);
				await shot(page, "04-feedback");
				phase = "next question";
				if (passage) await page.locator(reveal).click();
				await hasText(transfer.question);
				await page.setViewport({ width: 800, height: 720 });
				await page.waitForSelector('[data-testid="question-dock"] [data-kbdrow]', { visible: true });
				await waitForSidebar(page, false);
				assert.equal(await page.$eval('[data-testid="question-dock"] [data-kbdrow]', row => {
					const rect = row.getBoundingClientRect();
					return row.contains(document.elementFromPoint(rect.left + 8, rect.top + rect.height / 2));
				}), true);
				assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
				await shot(page, "04-check-narrow");
				await submit(transfer.options[0]!.label);
				await hasText(secondFeedback);
				await page.setViewport({ width: 1360, height: 880 });
				await waitForSidebar(page, true);
				assert.equal(new URL(page.url()).pathname, lesson);
				phase = "save";
				await clickButton("Save lesson note");
				const confirmation = '[role="group"]' + aria("Save lesson note");
				await page.waitForSelector(confirmation, { visible: true });
				await clickText(page, confirmation + " button", uiText("Cancel"));
				await page.waitForSelector(confirmation, { hidden: true });
				await assert.rejects(readFile(file), { code: "ENOENT" });
				assert.equal(app.requests.length, 5);
				await clickButton("Save lesson note");
				await page.waitForSelector(confirmation, { visible: true });
				await shot(page, "05-confirm");
				await clickButton("Confirm save");
				phase = "native retry";
				await page.waitForSelector('[data-testid="dsh-retry"]', { visible: true });
				await shot(page, "05-retry");
				await page.waitForSelector('[data-testid="dsh-retry"]', { hidden: true });
				phase = "preview";
				await clickButton("View Markdown");
				const preview = aria("Saved Markdown preview");
				await page.waitForSelector(preview, { visible: true });
				assert.equal(await page.$eval(preview, node => node.textContent), note);
				assert.equal(original, true);
				await page.$eval(preview, node => node.scrollIntoView({ block: "center" }));
				await shot(page, "06-note");
				assert.equal(app.requests.length, plan.length);
				assert.deepEqual(app.requests[6]?.messages, app.requests[7]?.messages);
				assert.deepEqual(actions, ["text", "answer", "answer", "save-markdown"]);
				assert.deepEqual(failures, []);
				phase = "exit";
				if (child.connected) child.disconnect();
				await ended;
				assert.equal(await readFile(file, "utf8"), note);
			} catch (error) {
				t.diagnostic("Failed at " + phase + ", model requests " + app.requests.length + ", responses " + failures.join(", "));
				await shot(page, "incomplete-" + phase).catch(() => undefined);
				throw error;
			}
		} finally { await browser.close(); }
	} finally {
		if (child.connected) child.disconnect();
		await ended;
	}
}
