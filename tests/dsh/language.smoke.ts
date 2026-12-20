import assert from "node:assert/strict";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("Chinese first launch, live English switch, persistent language and available voice services", { timeout: 110_000 }, async t => {
	const fixture = await tutorFixture(t, () => "No requests expected");
	const { base, headers, api, restart } = await desktopFixture(t, fixture);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1320, height: 840 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(14000);
		await page.setRequestInterception(true);
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			void req.continue({ headers: { ...req.headers(), ...headers } });
		});
		const click = async (key: string) => {
			t.diagnostic("Click " + key);
			const selector = '[data-testid="' + key + '"]';
			await page.waitForSelector(selector, { visible: true });
			await page.click(selector);
		};
		const verify = async (locale: string, label: string) => {
			await page.waitForFunction((lang, text) => document.documentElement.lang === lang &&
				document.querySelector('[data-testid="dsh-mode-learn"]')?.textContent === text, {}, locale, label);
			if (process.env.LH_DSH_SCREENSHOTS) {
				await wait(300);
				await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, locale + (await page.$('[data-testid="settings-dialog"]') ? "-general" : "") + ".png") as `${string}.png` });
			}
		};
		const general = async () => { await click("settings-entry"); await click("settings-nav-general"); };
		const url = base + "/chat/new";
		await Promise.all([page.waitForResponse(r => r.url() === base + "/api/settings"), page.goto(url)]);
		await verify("zh-CN", "纯净带学");
		await general();
		await page.waitForSelector('[data-testid="ui-language-zh"][aria-pressed=true]');
		const plugins = ["coding-questions", "drawing-pad", "flashcards", "rich-code-blocks", "session-notes"];
		const verifyPlugins = async (names: string[]) => {
			for (const [index, id] of plugins.entries()) {
				const selector = '[data-testid="settings-nav-plugin:' + id + '"]';
				await page.waitForSelector(selector);
				assert.equal(await page.$eval(selector, el => el.textContent), names[index]);
			}
		};
		// A fresh fixture has all core plugins disabled. Only enable them in this temporary profile.
		await click("settings-nav-core-plugins");
		for (const id of plugins) {
			const toggle = '[data-testid="plugin-' + id + '"] [role="switch"]';
			await page.waitForSelector(toggle + ':not(:disabled)');
			if (await page.$(toggle + '[aria-checked=false]')) await page.click(toggle);
			await page.waitForSelector('[data-testid="settings-nav-plugin:' + id + '"]');
		}
		await verifyPlugins(["编程题", "画板", "闪卡", "增强代码块", "会话笔记"]);
		if (process.env.LH_DSH_SCREENSHOTS) {
			await wait(300);
			await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "zh-core-plugins.png") as `${string}.png` });
		}
		await click("settings-nav-plugin:rich-code-blocks");
		await page.waitForFunction(() => document.querySelector('[data-testid="section-plugin-rich-code-blocks"]')?.textContent?.includes("化学结构式"));
		await click("settings-nav-general");
		await click("ui-language-en");
		await verify("en", "Guided learning");
		await verifyPlugins(["Coding questions", "Drawing Pad", "Flashcards", "Rich code blocks", "Session Notes"]);
		assert.equal(await page.$eval('[data-testid="settings-nav-general"]', e => e.textContent), "General");
		await click("settings-close");
		await page.waitForSelector('[data-testid="settings-dialog"]', { hidden: true });
		assert.equal((await (await api("/api/settings")).json()).settings.general.uiLanguage, "en");
		await page.goto("about:blank");
		await restart();
		t.diagnostic("Server restarted");
		await Promise.all([page.waitForResponse(r => r.url() === base + "/api/settings"), page.goto(url)]);
		await verify("en", "Guided learning");
		// Workspace hydration applies the desktop palette after the first paint.
		// Compare resting styles, not an intermediate color in the CSS transition.
		await page.waitForFunction(() => document.documentElement.dataset.dshDesktop === "true" &&
			document.querySelector('[data-testid="settings-entry"]') &&
			!document.querySelector("aside")?.getAnimations({ subtree: true }).some(a =>
				a instanceof CSSTransition && a.transitionProperty === "color" && a.playState === "running"));
		const nav = await page.evaluate(() => ["dsh-library","dsh-graph","new-session","new-session-practice","dsh-all-tasks","dsh-native","settings-entry"].map(id => {
			const button = document.querySelector('[data-testid="' + id + '"]')!;
			const css = getComputedStyle(button);
			const icon = button.querySelector("svg")!.getBoundingClientRect();
			return [css.fontFamily, css.fontSize, css.fontWeight, css.lineHeight, css.letterSpacing, css.textTransform, css.color, css.height, icon.width, icon.x];
		}));
		for (const style of nav) assert.deepEqual(style, nav[0]);
		assert.equal(nav[0]![5], "none");
		await general();
		await click("ui-language-zh");
		await verify("zh-CN", "纯净带学");
		const labels = await page.$$eval('[data-testid="section-general"] .dsh-setting-label', elements => elements.map(el => {
			const css = getComputedStyle(el);
			return [css.fontFamily, css.fontSize, css.fontWeight, css.lineHeight, el.getBoundingClientRect().x];
		}));
		assert.ok(labels.length >= 3);
		for (const style of labels) assert.deepEqual(style, labels[0]);
		const gaps = await page.$$eval('[data-testid="section-general"] > div > :is([data-testid="ui-language"], .ds-security, [data-testid="row-version"])', cards =>
			// Layout pixels are independent of the dialog's entrance scale.
			cards.slice(1).map((card, i) => (card as HTMLElement).offsetTop -
				(cards[i] as HTMLElement).offsetTop - (cards[i] as HTMLElement).offsetHeight));
		assert.deepEqual(gaps, [14, 14]);
		await click("settings-nav-voice");
		await page.waitForSelector('[data-testid="voice-settings"]');
		const picker = '[data-testid="dsh-voice-picker"]';
		assert.equal(await page.$(picker), null);
		assert.equal((await page.$$('[data-testid^="voice-model-"]')).length, 4);
		await page.waitForSelector('[data-testid="voice-model-qwen3-asr"]');
		await api("/api/keys/GROQ_API_KEY", { value: "local-test-only" }, "PUT");
		await page.reload();
		await page.waitForSelector(picker);
		await page.locator(picker).click();
		const menu = '[data-testid="dsh-voice-picker-menu"]';
		await page.waitForSelector(menu, { visible: true });
		assert.deepEqual(await page.$$eval(menu + ' [role="menuitemradio"]', buttons => buttons.map(b => b.getAttribute("value"))), ["groq"]);
		await page.keyboard.press("Escape");
		await page.waitForSelector(menu, { hidden: true });
		assert.equal(await page.$eval(picker, e => (e as HTMLButtonElement).value), "");
		await api("/api/keys/GROQ_API_KEY", {}, "DELETE");
		await page.reload();
		await verify("zh-CN", "纯净带学");
		assert.deepEqual((await (await api("/api/settings")).json()).availableEngines, []);
		assert.equal(await page.$(picker), null);
		assert.equal(fixture.requests.length, 0);
	} finally { await browser.close(); }
});
