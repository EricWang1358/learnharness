import assert from "node:assert/strict";
import { mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { LegacyCourse } from "../../src/core/dsh-workspace.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("open an imported lesson, preview its source and generate a card from its plan", { timeout: 110000 }, async t => {
	let target = "";
	const fixture = await tutorFixture(t, () => ({ name: "submit_result", input: { result: { propositions: [
		{ propositionId: target, cards: [{ question: "一加一是多少？", answer: "二" }] },
	] } } }));
	const { base, api, headers, select, workspace, data } = await desktopFixture(t, fixture);
	const root = resolve(fixture.home, "数学");
	const dir = resolve(fixture.home, "LearnHarness/data/chats");
	await mkdir(root);
	await mkdir(dir, { recursive: true });
	const source = resolve(dir, "chat_old.json");
	const record = { id: "chat_old", title: "加法入门", updatedAt: new Date().toISOString(),
		messages: [{ id: "a", role: "user", content: "旧课问题" },
			{ id: "b", role: "assistant", content: [{ type: "thinking", thinking: "never-copy" }, { type: "text", text: "旧课回答" }] }],
		tree: { nodes: [{ id: "add", title: "加法", summary: "计算两个数的和" }], edges: [], version: 1 } };
	await writeFile(source, JSON.stringify(record));
	const space = await select(await realpath(root));
	const provider = "classroom-local";
	const panel = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "模拟", baseURL: fixture.endpoint,
		api: "openai-completions", models: ["tutor"], vision: false, revision: panel.revision, key: "local-fixture" });
	const slot = { model: { provider, id: "tutor" } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	const old = await workspace<LegacyCourse[]>({ action: "legacy" });
	const { courses: [id] } = await workspace<{ courses: string[] }>({ action: "import", keys: [old[0]!.key], space: space.id });
	target = "plan:" + id + ":add";
	assert.equal(await readFile(source, "utf8"), JSON.stringify(record));
	await writeFile(source, JSON.stringify({ ...record, messages: [{ id: "c", role: "user", content: "原件新增" }] }));
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1360, height: 900 } });
	const page = await browser.newPage();
	try {
		page.setDefaultTimeout(15000);
		await page.setRequestInterception(true);
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			void req.continue({ headers: { ...req.headers(), ...headers } });
		});
		const click = async (key: string) => {
			t.diagnostic("Click " + key);
			await page.locator('[data-testid="' + key + '"]').click();
		};
		const button = async (selector: string, name: string) => {
			t.diagnostic("Click " + name);
			const match = await page.waitForFunction((css, label) =>
				Array.from(document.querySelectorAll<HTMLButtonElement>(css))
					.find(el => !el.disabled && el.offsetWidth && el.textContent?.trim() === label), {}, selector, name);
			const handle = match.asElement();
			assert.ok(handle, `Missing button: ${name}`);
			await (await handle.toElement("button")).click();
		};
		await page.goto(base + "/chat/" + id);
		const archive = '[data-testid="legacy-course-archive"]';
		await page.waitForSelector(archive + " button");
		const history = () => page.$eval(archive, el => (el as HTMLElement).innerText);
		assert.match(await history(), /旧课问题[\s\S]*旧课回答/);
		assert.doesNotMatch(await history(), /never-copy|原件新增/);
		await page.click(archive + " button");
		await page.waitForFunction(() => document.body.innerText.includes("原件新增"));
		await page.click(archive + " button");
		await page.waitForFunction(() => document.body.innerText.includes("旧课回答"));
		assert.equal(fixture.requests.length, 0);
		await click("settings-entry");
		await click("settings-nav-core-plugins");
		await page.locator('[data-testid="plugin-flashcards"] [role="switch"][aria-checked=false]:not(:disabled)').click();
		await page.waitForSelector('[data-testid="settings-nav-plugin:flashcards"]');
		await page.keyboard.press("Escape");
		await button('[data-testid="sidebar-actions"] button', "闪卡");
		await click("practice-props-chip");
		await click("cluster-toggle-" + id);
		await click("chain-checkbox-" + target);
		await click("chain-practice-done");
		await button(".fc-toolbar button", "生成");
		await page.waitForFunction(() => document.body.innerText.includes("生成闪卡"));
		await button("button", "开始");
		await page.waitForFunction(() => document.querySelector(".fc-library")?.textContent?.includes("加法入门"), { timeout: 30000 });
		assert.ok(fixture.requests.some(r => JSON.stringify(r.messages).includes(target)));
		assert.doesNotMatch(JSON.stringify(fixture.requests), /never-copy|旧课问题|原件新增/);

		// Recreate the old import format in the disposable profile. No source
		// file or archiveText field should be needed to display its saved tail.
		await unlink(source);
		const copy = resolve(data, "chats", id + ".json");
		const stored = JSON.parse(await readFile(copy, "utf8"));
		stored.messages[0].details = { propositions: [], chains: [] };
		delete stored.tree;
		await writeFile(copy, JSON.stringify(stored));
		await page.goto(base + "/chat/" + id);
		await page.waitForSelector(archive + " button");
		assert.match(await history(), /旧课问题[\s\S]*旧课回答/);
		assert.equal(await page.$('[data-testid="graph-context-card"]'), null);
		await page.click(archive + " button");
		await page.waitForSelector(archive + ' [role="status"]');
		assert.match(await history(), /旧课回答/);
		assert.equal(await readFile(copy, "utf8"), JSON.stringify(stored));
	} catch (error) {
		t.diagnostic(await page.evaluate(() => document.body.innerText.slice(-650)));
		throw error;
	} finally {
		await browser.close();
	}
});
