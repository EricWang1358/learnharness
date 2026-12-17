import assert from "node:assert/strict";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("packaged settings can import and then update a configured Desktop provider", { timeout: 90000 }, async t => {
	const fixture = await tutorFixture(t, () => "No model requests expected");
	const source = (model: string) => writeFile(resolve(fixture.home, "cordis.patch.yml"), JSON.stringify([
		{ id: "llm-pi-ai", config: { providers: {
			"sample-import": { displayName: "示例提供商", api: "openai-completions", baseURL: fixture.endpoint,
				apiKeyEnv: "SAMPLE_KEY", models: [{ id: model }] },
		} } },
	]));
	await source("model-1");
	await writeFile(resolve(fixture.home, ".credentials.yaml"), "version: 1\nrefs:\n  SAMPLE_KEY: fixture-only-key\n", { mode: 0o600 });
	const { base, headers, api } = await desktopFixture(t, fixture);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1320, height: 900 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(14000);
		await page.setRequestInterception(true);
		page.on("request", req => {
			if (new URL(req.url()).origin !== base) return void req.abort();
			void req.continue({ headers: { ...req.headers(), ...headers } });
		});
		await page.goto(base + "/chat/new");
		for (const id of ["settings-entry", "settings-nav-keys"]) {
			const selector = '[data-testid="' + id + '"]';
			await page.waitForSelector(selector, { visible: true });
			await page.click(selector);
		}
		const button = async (label: string) => {
			const handle = await page.waitForFunction(text => Array.from(document.querySelectorAll("button"))
				.find(b => !b.disabled && b.getClientRects().length && b.innerText.includes(text))!, {}, label);
			await handle.click();
		};
		for (const update of [false, true]) {
			if (update) await source("model-2");
			await button("从本机 DSH 导入/更新");
			const row = await page.waitForFunction(() => Array.from(document.querySelectorAll(".dsh-import-row"))
				.find(el => el.textContent?.includes("示例提供商"))!);
			const text = await row.evaluate(el => el.textContent ?? "");
			assert.equal(text.includes("已配置 · 可更新"), update);
			assert.ok(text.includes(update ? "model-2" : "model-1"));
			await row.evaluate(el => el.querySelector("input")!.click());
			await page.waitForSelector(".dsh-import-row input:checked");
			assert.equal(await row.evaluate(el => el.querySelectorAll("input")[1]?.checked), false);
			if (!update) await row.evaluate(el => el.querySelectorAll("input")[1]!.click());
			if (update && process.env.LH_DSH_SCREENSHOTS) await page.screenshot({
				path: resolve(process.env.LH_DSH_SCREENSHOTS, "provider-update.png") as `${string}.png`,
			});
			await button("导入/更新所选");
			await page.waitForSelector('[data-testid="dsh-desktop-import"]', { hidden: true });
			const panel = await (await api("/api/dsh-providers")).json();
			const saved = panel.rows.find((p: { id: string }) => p.id === "sample-import");
			assert.equal(saved.configured, true);
			assert.deepEqual(saved.models, [update ? "model-2" : "model-1"]);
			assert.doesNotMatch(JSON.stringify(panel), /fixture-only-key/);
		}
	} finally { await browser.close(); }
});
