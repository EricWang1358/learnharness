/** Isolated desktop fixture, local tutor and a browser with no audio permissions.
 * LH_DSH_BROWSER_TEST=1 node --import tsx --test tests/dsh/settings-preferences.smoke.ts */
import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const selector = (name: string) => '[data-testid="' + name + '"]';
const answer = selector("practice-thinking-field") + ' [contenteditable="true"]';

test("history navigation respects settings focus and a saving plugin switch keeps the keyboard", {
	timeout: 80_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const fixture = await tutorFixture(t, () => assert.fail("settings should not call the tutor"));
	const { base, headers, api, select } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "焦点测试");
	await mkdir(folder);
	await select(await realpath(folder));
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "focus-fixture";
	await api("/api/dsh-providers", { action: "add", provider, name: "Local", api: "openai-completions",
		models: ["tutor"], baseURL: fixture.endpoint, key: "local-fixture", revision });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1060, height: 800 } });
	t.after(() => browser.close());
	const page = await browser.newPage();
	page.setDefaultTimeout(12_000);
	let writes = 0;
	const gate = Promise.withResolvers<void>();
	await page.setRequestInterception(true);
	page.on("request", async request => {
		if (new URL(request.url()).origin !== base) return void request.abort();
		if (request.url() === base + "/api/plugins/flashcards" && request.method() !== "GET" && ++writes === 1) await gate.promise;
		await request.continue({ headers: { ...request.headers(), ...headers } });
	});
	const click = (key: string) => page.locator(selector(key)).click();
	const composer = selector("composer") + ' [contenteditable="true"]';
	await page.goto(base + "/");
	await page.waitForSelector(selector("dsh-access"));
	await click("new-session-practice");
	await page.waitForSelector(selector("practice-props-chip"), { visible: true });
	await page.goBack();
	await page.waitForFunction(() => location.pathname === "/");
	await click("settings-entry");
	await page.waitForFunction(s => document.activeElement === document.querySelector(s), {}, selector("settings-search"));
	await page.goForward();
	await page.waitForSelector(selector("practice-props-chip"), { visible: true });
	await page.waitForSelector(composer);
	await page.keyboard.type("XYZ");
	assert.equal(await page.$eval(selector("settings-search"), el => (el as HTMLInputElement).value), "XYZ");
	assert.doesNotMatch(await page.$eval(composer, el => el.textContent!), /XYZ/);
	await click("settings-search-clear");
	await click("settings-nav-core-plugins");
	const toggle = selector("plugin-flashcards") + ' [role="switch"]';
	await page.waitForSelector(toggle);
	const original = await page.$eval(toggle, el => el.getAttribute("aria-checked"));
	await page.locator(toggle).click();
	try {
		await page.waitForSelector(toggle + '[aria-busy="true"][aria-disabled="true"]');
		assert.ok(await page.$eval(toggle, el => el === document.activeElement));
		await page.keyboard.press("Space");
	} finally {
		gate.resolve();
	}
	const settled = async (expected: string | null) => {
		await page.waitForSelector(toggle + '[aria-checked="' + expected + '"]:not([aria-busy="true"])');
		assert.ok(await page.$eval(toggle, el => el === document.activeElement));
	};
	await settled(original === "true" ? "false" : "true");
	assert.equal(writes, 1);
	await page.keyboard.press("Space");
	await settled(original);
	assert.equal(writes, 2);
});

test("desktop settings search, delayed pages, reset and undo keep an open practice intact", {
	timeout: 100_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	let turn = 0;
	const fixture = await tutorFixture(t, n => {
		if (!fixture.requests[n - 1]!.tools?.some(x => x.function.name === "problem")) return "课堂测试";
		if (++turn === 1) return { name: "problem", input: { mode: "recall", statement: "填空题：3 + 4 = ___。", modelSolution: "7" } };
		if (turn === 2) return { name: "conclude", input: { outcome: "solved", verdict: "正确。",
			rung: null, missClass: null, retest: false } };
		return "结束。";
	});
	const { base, headers, api, select, restart } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "课堂测试");
	await mkdir(folder);
	await select(await realpath(folder));
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "settings-fixture";
	await api("/api/dsh-providers", { action: "add", provider, name: "Local", api: "openai-completions",
		models: ["tutor"], baseURL: fixture.endpoint, key: "local-fixture", revision });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	await api("/api/settings/appearance", { theme: "default", questionFontSize: 26, proseFontSize: 18 }, "PUT");
	const settings = async () => (await (await api("/api/settings")).json()).settings;
	const original = await settings();
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1060, height: 800 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(14_000);
		const privateQuery = "synthetic-search-only-16384";
		const answers: string[] = [];
		let leaked = false;
		let malformedRead = false;
		let refuseAppearance = false;
		let pauseAppearance: ((resume: () => Promise<void>) => void) | undefined;
		await page.setRequestInterception(true);
		page.on("request", request => {
			if (request.url().includes(privateQuery) || request.postData()?.includes(privateQuery)) leaked = true;
			if (new URL(request.url()).origin !== base) return void request.abort();
			if (malformedRead && request.url() === base + "/api/settings" && request.method() === "GET") {
				return void request.respond({ status: 200, contentType: "application/json", body: "{}" });
			}
			const resume = () => request.continue({ headers: { ...request.headers(), ...headers } });
			if (pauseAppearance && request.url() === base + "/api/settings/appearance" && request.method() === "PUT") {
				pauseAppearance(resume);
				pauseAppearance = undefined;
				return;
			}
			if (request.url() === base + "/api/chat" && request.method() === "POST") {
				const { input } = JSON.parse(request.postData()!);
				if (input.type === "thinking") answers.push(input.text);
			}
			if (refuseAppearance && request.url() === base + "/api/settings/appearance" && request.method() === "PUT") {
				refuseAppearance = false;
				const error = "Test failure\n".repeat(40) + "secret=fixture-only-475\nLAST";
				return void request.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ error }) });
			}
			void resume();
		});
		const click = (key: string) => page.locator(selector(key)).click();
		const focused = (key: string) => page.waitForFunction(s => document.activeElement === document.querySelector(s), {}, selector(key));
		const write = async (section: string, action: () => Promise<unknown>, status = 200) => {
			const [res] = await Promise.all([page.waitForResponse(r => r.url() === base + "/api/settings/" + section &&
				r.request().method() === "PUT"), action()]);
			assert.equal(res.status(), status);
		};
		const choose = async (key: string, value: string, section: string) => {
			await click(key);
			await write(section, () => page.locator(selector(key + "-menu") + ' button[value="' + value + '"]').click());
			await page.waitForFunction((s, v) => document.querySelector<HTMLButtonElement>(s)?.value === v, {}, selector(key), value);
			await focused(key);
		};
		const find = async (text: string, target: string, pointer = false) => {
			await page.focus(selector("settings-search"));
			await page.keyboard.sendCharacter(text);
			const row = selector("settings-results") + ' [data-target="' + target + '"]';
			await page.waitForSelector(row);
			if (pointer) await page.locator(row).click();
			else {
				assert.equal(await page.$eval(row, el => el.getAttribute("aria-selected")), "true", text);
				await page.keyboard.press("Enter");
			}
			await page.waitForFunction(s => !!document.querySelector(s)?.closest("[data-setting-found]"), {}, selector(target));
		};
		await page.goto(base + "/chat/new?mode=practice");
		await page.waitForSelector(selector("practice-props-chip"), { visible: true });
		await page.locator(selector("composer") + ' [contenteditable="true"]').click();
		await page.keyboard.sendCharacter("练习填空题");
		await page.keyboard.press("Enter");
		await page.waitForSelector(answer, { visible: true });
		await page.locator(answer).click();
		await page.keyboard.type("7");
		// Reflow can hide the insertion point in the text area, in the
		// enclosing question viewport, or both. No second keystroke needed.
		await page.$eval(answer, el => {
			const data = new DataTransfer();
			data.setData("text/plain", "\n这是我的计算过程。".repeat(28) + "结果是 7。");
			el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
		});
		for (const viewport of [{ width: 1060, height: 800 }, { width: 640, height: 600 }]) {
			await page.setViewport(viewport);
			await page.waitForFunction(s => {
				const field = document.querySelector(s);
				const selection = document.getSelection();
				if (!field?.textContent?.endsWith("结果是 7。") || field !== document.activeElement || !selection?.rangeCount) return false;
				const cursor = selection.getRangeAt(0).getBoundingClientRect();
				return cursor.height > 0 && [field, field.closest("[data-dock-viewport]")!].every(el => {
					const bounds = el.getBoundingClientRect();
					return bounds.top <= cursor.top + 2 && cursor.bottom <= bounds.bottom + 2;
				});
			}, {}, answer);
		}
		await page.$eval(answer, el => document.getSelection()!.selectAllChildren(el));
		await page.keyboard.sendCharacter("7");
		await page.setViewport({ width: 1060, height: 800 });
		malformedRead = true;
		await click("settings-entry");
		await page.waitForSelector(selector("settings-reload"), { visible: true });
		malformedRead = false;
		await click("settings-reload");
		await click("settings-nav-classroom");
		const sizes = await page.$eval(selector("classroom-preview"), el => {
			const rows = el.querySelectorAll('[data-testid="classroom-preview-options"] > div');
			const fonts = ["p.lh-prose", ".lh-question-text", '[data-testid="classroom-preview-answer"]']
				.map(s => getComputedStyle(el.querySelector(s)!).fontSize);
			return [...fonts,
				rows[0]!.getBoundingClientRect().bottom <= rows[1]!.getBoundingClientRect().top];
		});
		assert.deepEqual(sizes, ["18px", "26px", "18px", true]);
		// Two pages edit one appearance record. Hold the first PUT until
		// the user has committed a second, unrelated change.
		const held = new Promise<() => Promise<void>>(resolve => { pauseAppearance = resolve; });
		await click("classroom-choiceSpacing");
		await page.locator(selector("classroom-choiceSpacing-menu") + ' button[value="roomy"]').click();
		const resume = await held;
		await focused("classroom-choiceSpacing");
		await page.keyboard.press("Enter");
		await page.keyboard.press("ArrowDown");
		assert.equal(await page.$(selector("classroom-choiceSpacing-menu")), null);
		await click("classroom-open-appearance");
		await focused("input-prose-size");
		const saved = page.waitForResponse(r => r.url() === base + "/api/settings/appearance"
			&& r.request().method() === "PUT" && JSON.parse(r.request().postData()!).proseFontSize === 22);
		await page.locator(selector("input-prose-size")).fill("22");
		await page.keyboard.press("Enter");
		await resume();
		assert.ok((await saved).ok());
		assert.deepEqual((await settings()).appearance, { ...original.appearance, proseFontSize: 22, classroom: { choiceSpacing: "roomy" } });
		await click("settings-nav-classroom");
		await page.focus(selector("settings-search"));
		await page.keyboard.sendCharacter(privateQuery);
		await page.keyboard.press("Escape");
		await page.waitForSelector(selector("settings-results"), { hidden: true });
		assert.equal(await page.evaluate(q => [localStorage, sessionStorage].some(store =>
			Object.values(store).some(value => String(value).includes(q))), privateQuery), false);
		// The pointer removes a result before the provider list has loaded.
		await find("默认主模型", "dsh-default-model", true);
		await focused("dsh-default-model");
		await find("Ctrl + Enter", "classroom-submitShortcut");
		await choose("classroom-submitShortcut", "mod-enter", "appearance");
		await page.keyboard.press("Tab");
		await focused("classroom-usageSummary");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Tab");
		await page.keyboard.up("Shift");
		await focused("classroom-submitShortcut");
		await find("语音快捷键", "kbd-row-toggle-dictation");
		await focused("kbd-row-toggle-dictation");
		await page.keyboard.press("Tab");
		await focused("kbd-rebind-toggle-dictation");
		await find("Question submit", "kbd-row-question-submit");
		await focused("kbd-row-question-submit");
		assert.match(await page.$eval(selector("kbd-row-question-submit") + " kbd", el => el.textContent ?? ""), /^(Ctrl\+|⌘)↵$/);
		await click("kbd-open-submit-preference");
		await focused("classroom-submitShortcut");
		await find("综合题", "teaching-finale");
		await choose("teaching-finale", "offer", "agent");
		await find("考前冲刺", "teaching-presets");
		await click("teaching-preset-exam");
		await page.waitForSelector(selector("teaching-preset-preview"));
		assert.deepEqual((await settings()).agent.teaching, { finale: "offer" });
		await write("agent", () => click("teaching-preset-apply"));
		await page.waitForSelector(selector("teaching-preset-undo"));
		await focused("teaching-preset-exam");
		assert.equal((await settings()).agent.teaching.difficulty, "exam");
		await write("agent", () => click("teaching-preset-undo"));
		await page.waitForSelector(selector("teaching-preset-undo"), { hidden: true });
		await focused("teaching-preset-exam");
		assert.deepEqual((await settings()).agent.teaching, { finale: "offer" });
		await find("重置字号", "restore-size");
		await focused("restore-size");
		const sizeSummary = selector("restore-preview-size") + " summary";
		await page.locator(sizeSummary).click();
		await page.waitForSelector(selector("restore-preview-size") + " dl", { visible: true });
		assert.match(await page.$eval(selector("restore-preview-size"), el => el.textContent ?? ""), /22 px.*16 px/);
		await page.locator(sizeSummary).click();
		await page.focus(selector("restore-size"));
		await page.keyboard.press("Enter");
		assert.equal((await settings()).appearance.questionFontSize, 26);
		await page.keyboard.press("Tab");
		await focused("reset-size");
		refuseAppearance = true;
		await write("appearance", () => page.keyboard.press("Enter"), 500);
		await page.waitForSelector(selector("restore-size") + " [role=alert]");
		const notice = await page.$eval(selector("settings-error"), el => {
			const r = el.getBoundingClientRect();
			const body = el.querySelector("[role=alert]")!;
			return { text: el.textContent ?? "", scroll: body.scrollHeight > body.clientHeight,
				hit: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
		});
		assert.ok(notice.hit && notice.scroll);
		assert.match(notice.text, /HTTP 500[\s\S]*LAST/);
		assert.doesNotMatch(notice.text, /fixture-only-475/);
		await focused("reset-size");
		assert.equal((await settings()).appearance.questionFontSize, 26);
		await write("appearance", () => page.keyboard.press("Enter"));
		await page.waitForFunction(s => document.querySelector(s)?.textContent === "撤销恢复", {}, selector("reset-size"));
		assert.equal(await page.$(selector("settings-error")), null);
		await focused("reset-size");
		assert.equal((await settings()).appearance.questionFontSize, undefined);
		await write("appearance", () => click("reset-size"));
		await find("界面语言", "ui-language");
		await write("general", () => click("ui-language-en"));
		await page.setViewport({ width: 635, height: 720 });
		await find("题干字号", "row-question-size");
		await page.waitForSelector(selector("settings-search") + '[placeholder="Search settings"]');
		assert.ok(await page.$eval(selector("settings-content"), el => el.scrollWidth - el.clientWidth <= 2));
		await click("settings-close");
		await page.waitForSelector(selector("settings-dialog"), { hidden: true });
		assert.equal(await page.$eval(answer, el => el.textContent), "7");
		await page.focus(answer);
		// Programmatic focus after a modal puts the caret at the beginning in
		// Chromium. Append an explanation after the original answer.
		await page.keyboard.press("End");
		await page.$eval(answer, el => el.dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
		})));
		await page.keyboard.press("Enter");
		await page.keyboard.sendCharacter("because 3 + 4 = 7");
		assert.deepEqual(answers, []);
		await page.keyboard.down("Control");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Control");
		await page.waitForSelector(selector("next-problem-button"), { visible: true });
		assert.deepEqual(answers, ["7\nbecause 3 + 4 = 7"]);
		await page.goto("about:blank");
		await restart();
		const stored = await settings();
		assert.deepEqual(stored.models, original.models);
		assert.deepEqual(stored.agent.teaching, { finale: "offer" });
		assert.deepEqual(stored.appearance, { ...original.appearance, proseFontSize: 22, classroom: { choiceSpacing: "roomy", submitShortcut: "mod-enter" } });
		assert.equal(stored.general.uiLanguage, "en");
		assert.equal(leaked, false);
	} finally { await browser.close(); }
});
