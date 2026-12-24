import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("a saved answer survives quota exhaustion, desktop restart and switching the bottom model picker", {
	timeout: 120_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const reply = "两个实例的属性互相独立，解释正确。";
	const fixture = await tutorFixture(t, n => n === 1 ? {
		name: "recall", input: { question: "为什么两个实例可以有不同的属性？", correctAnswer: "实例有各自的属性。" },
	} : n === 2 ? { quota: true } : reply);
	const { base, headers, api, select, workspace, restart } = await desktopFixture(t, fixture);
	const root = resolve(fixture.home, "实例属性");
	await mkdir(root);
	await select(await realpath(root));
	const provider = "local-lesson";
	const models = ["lesson-first", "lesson-text", "lesson-backup"];
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", {
		action: "add", provider, name: "Local", revision, api: "openai-completions", models, vision: true,
		modelDetails: models.map(id => ({ id, input: id === "lesson-text" ? ["text"] : ["text", "image"] })),
		baseURL: fixture.endpoint, key: "local-fixture", retryPolicy: { mode: "normal", maxRetries: 0 },
	});
	await api("/api/settings/models", { strong: { model: { provider, id: models[0] } } }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	const { id } = await (await api("/api/chats", { title: "实例的属性" })).json();
	await workspace({ action: "course", course: id, mode: "learn", permission: "read-only", notes: false });
	const course = base + "/chat/" + id;
	const record = async () => (await api("/api/chats/" + id)).json();
	await (await api("/api/chat", { chatId: id, input: { type: "text", text: "请考我一道 Python 简答题。" } })).text();
	await (await api("/api/chats/" + id + "/stream")).text();
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1152, height: 820 } });
	const page = await browser.newPage();
	const capture = async (name: string) => {
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LH_DSH_SCREENSHOTS, "answer-" + name + ".png") });
	};
	try {
		page.setDefaultTimeout(20_000);
		const submitted: { type: string }[] = [];
		await page.setRequestInterception(true);
		page.on("request", request => {
			const url = new URL(request.url());
			if (url.origin !== base) return void request.abort();
			if (url.pathname === "/api/chat" && request.method() === "POST") submitted.push(JSON.parse(request.postData()!).input);
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const retry = "[data-testid=retry-answer-reply]";
		const composer = "[data-testid=composer] [contenteditable=true]";
		const answer = "[data-testid=answer-field] [contenteditable=true]";
		const choose = async (id: string) => {
			await page.locator("[data-testid=stats-model]").click();
			await page.locator("[data-testid=model-option-" + id + "]").click();
			await page.waitForFunction(model => document.querySelector("[data-testid=stats-model]")?.textContent?.includes(model)
				&& !document.querySelector("[data-testid=model-menu]"), {}, id);
		};
		await page.goto(course);
		await page.locator(answer).click();
		const text = "我的推理如下。" + "属性保存在各自的实例中。".repeat(45);
		await page.keyboard.sendCharacter(text);
		await page.$eval(answer, element => {
			const canvas = document.createElement("canvas");
			canvas.getContext("2d")!.fillText("a.receiver", 15, 20);
			const transfer = new DataTransfer();
			const bytes = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]!), c => c.charCodeAt(0));
			transfer.items.add(new File([bytes], "answer.png", { type: "image/png" }));
			element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
		});
		await page.waitForSelector("[data-testid=answer-field] [data-testid=pending-images] img");
		await page.locator("[data-testid=question-dock] button[type=submit]:enabled").click();
		await page.waitForSelector(retry, { visible: true });
		const saved = await record();
		assert.equal(saved.turnDiagnostic.saved, "answer");
		assert.equal(saved.turnDiagnostic.status, 429);
		assert.match(saved.turnDiagnostic.code, /QUOTA/);
		assert.equal(fixture.requests.length, 2);
		await capture("saved");
		await page.goto("about:blank");
		await restart();
		await page.setViewport({ width: 780, height: 700 });
		await page.goto(course);
		await page.waitForSelector(retry, { visible: true });
		assert.equal((await record()).turnDiagnostic.at, saved.turnDiagnostic.at);
		const draft = "下一步想问类属性。";
		await page.locator(composer).click();
		await page.keyboard.sendCharacter(draft);
		await choose("lesson-text");
		const postRetry = async () => {
			const [response] = await Promise.all([
				page.waitForResponse(r => r.url() === base + "/api/chat" && r.request().method() === "POST"),
				page.locator(retry).click(),
			]);
			return response;
		};
		const refused = await postRetry();
		assert.equal(refused.status(), 400);
		await page.waitForFunction(() => document.querySelector("[data-testid=dsh-turn-error]")?.textContent?.includes("图片"));
		assert.equal(fixture.requests.length, 2);
		await choose("lesson-backup");
		await capture("switch");
		assert.equal(fixture.requests.length, 2, "restarting or switching never starts inference");
		const accepted = await postRetry();
		if (!accepted.ok()) {
			const message = (await accepted.json()).error;
			t.diagnostic("Retry refused: " + (/^This answer includes images/.test(message) ? "image" :
				/^The saved answer/.test(message) ? "stale" : /^Unsupported/.test(message) ? "unsupported" : "other"));
		}
		assert.equal(accepted.status(), 200);
		await page.waitForFunction(s => document.body.innerText.includes(s), {}, reply);
		await page.waitForSelector("[data-testid=dsh-turn-error]", { hidden: true });
		assert.equal(await page.$eval(composer, e => e.textContent), draft);
		assert.deepEqual(submitted.map(x => x.type), ["answer", "retry-answer", "retry-answer"]);
		for (const input of submitted.slice(1)) assert.deepEqual(Object.keys(input).sort(), ["answerId", "failedAt", "type"]);
		assert.equal(fixture.requests.length, 3);
		assert.equal(fixture.requests.at(-1)!.model, "lesson-backup");
		const wire = JSON.stringify(fixture.requests.at(-1)!.messages);
		assert.equal(wire.split(text).length, 2);
		assert.equal(wire.split('"image_url":').length, 2);
		const settled = await record();
		assert.deepEqual(settled.messages.slice(0, -1), saved.messages);
		assert.equal(settled.turnDiagnostic, undefined);
		await capture("success");
	} catch (error) {
		t.diagnostic("Local model requests: " + fixture.requests.length);
		await capture("error");
		throw error;
	} finally {
		await browser.close();
	}
});
