import { once } from "node:events";
import { createServer } from "node:http";
import { dshQuote } from "../../src/server/dsh-prices.ts";
import assert from "node:assert/strict";
import { desktopFixture } from "./desktop-fixture.ts";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { DshPanel } from "../../src/core/contracts/dsh-classroom.ts";
import { localDeepSeekPatch, tutorFixture } from "./upstream.ts";
import { appendFile } from "node:fs/promises";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

test("the bundled DeepSeek adapter can open deepseek-flash with max reasoning", { timeout: 60000 }, async t => {
	const root = resolve(process.env.LH_DSH_SMOKE_SERVER ?? ".next", "dsh");
	const { home, env, requests, endpoint } = await tutorFixture(t, () => undefined);
	await appendFile(resolve(home, "cordis.patch.yml"), localDeepSeekPatch(endpoint));
	const classroom = startClassroom({
		cwd: home, node: resolve(root, "node.exe"), entry: resolve(root, "worker.ts"),
		env: { ...env, DEEPSEEK_API_KEY: "local-fixture", LH_DSH_DESKTOP_PROVIDERS: "1" },
	});
	try {
		const models = await classroom.catalog();
		const provider = "deepseek-official", model = "deepseek-flash", reasoningEffort = "max";
		assert.ok(models.find(m => m.provider === provider && m.id === model)?.efforts.includes(reasoningEffort));
		await classroom.open({ sessionId: "deepseek-test", instructions: "Test", model: { provider, model, reasoningEffort }, tools: [] });
		await classroom.release("deepseek-test");
		assert.equal(requests.length, 0);
	} finally { await classroom.close(); }
});

// Reproduce the original first-message failure. Hold even the first token
// until the UI has shown the wait state and reattached to the live request.
for (const protocol of ["OpenAI", "DeepSeek Messages"]) {
	if (process.env.LH_DSH_BROWSER_TEST !== "1") continue;
	const official = protocol === "DeepSeek Messages";
	const mainBuild = !!process.env.LH_DSH_MAIN_BUILD;
	test(`${mainBuild ? "Main" : "Release"} first message · ${protocol}, reload before tokens and live reasoning`, { timeout: 85000 }, async t => {
		const next = Promise.withResolvers<void>();
		const begin = Promise.withResolvers<void>(), body = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
		async function* response() {
			await begin.promise;
			yield { reasoning_content: "开课准备" };
			await next.promise;
			yield { reasoning_content: "，梳理问题" };
			if (official) yield { content: "" };
			await body.promise;
			yield { content:"正文已开始" };
			await finish.promise;
			yield { content:"，已结束。" };
		}
		const service = await tutorFixture(t, () => ({ stream:response() }));
		const profile = mainBuild ? "LearnHarness DSH Main/data" : "LearnHarness DSH/data";
		if (official) service.env.DEEPSEEK_API_KEY = "local-fixture";
		const { base, headers, api } = await desktopFixture(t, service, profile, official ? localDeepSeekPatch(service.endpoint) : "");
		const provider = official ? "deepseek-official" : "first-lesson";
		if (!official) {
			const panel = await (await api("/api/dsh-providers")).json();
			await api("/api/dsh-providers", { action:"add", provider, name:"课堂模拟", baseURL:service.endpoint,
				api:"openai-completions", models:["tutor"], vision:!mainBuild, revision:panel.revision, key:"local-fixture" });
		}
		const effort = mainBuild ? "max" : "high";
		const slot = official ? { model: { provider, id: "deepseek-flash" }, thinkingLevel: effort }
			: { model: { provider, id: "tutor" } };
		await api("/api/settings/models", mainBuild ? { strong:slot } : { strong:slot, cheap:slot, vision:slot }, "PUT");
		const { default: puppeteer } = await import("puppeteer-core");
		const browser = await puppeteer.launch({ headless:true, channel:"chrome", defaultViewport:{ width:1320, height:840 } });
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(15000);
			await page.setRequestInterception(true);
			page.on("request", req => {
				if (new URL(req.url()).origin !== base) return void req.abort();
				void req.continue({ headers:{ ...req.headers(), ...headers } });
			});
			const thinking = '[data-testid="agent-thinking"]';
			const see = (s:string) => page.waitForFunction(str => document.body.innerText.includes(str), {}, s);
			const active = async () => {
				await page.waitForSelector(thinking + '[aria-expanded="true"]', { visible:true });
				assert.match(await page.$eval(thinking, el => el.textContent ?? ""), /思考中|thinking/iu);
				assert.equal(await page.$$(thinking).then(list => list.length), 1);
			};
			await page.goto(base + "/chat/new");
			if (mainBuild) await page.waitForSelector('[data-testid="dsh-mode-learn"][aria-pressed=true]');
			await page.waitForSelector('[data-testid="composer"] [contenteditable=true]', { visible:true });
			await page.waitForNetworkIdle({ idleTime:500, concurrency:3 });
			await see(slot.model.id);
			await page.click('[data-testid="composer"] [contenteditable=true]');
			await page.keyboard.type("hi");
			await page.waitForSelector('[data-testid="composer"] button[aria-label="发送"]:enabled');
			await page.keyboard.press("Enter");
			for (let i=0; !service.requests.length && i<120; i++) await wait(100);
			assert.equal(service.requests.length, 1);
			if (official) {
				const req = service.requests[0]!;
				assert.equal(req.model, "deepseek-flash");
				assert.equal(req.thinking?.type, "enabled");
				assert.equal(req.output_config?.effort, effort);
				assert.equal(req.stream, true);
			}
			await active();
			await page.reload();
			await active();
			begin.resolve();
			await see("开课准备");
			next.resolve();
			const both = "开课准备，梳理问题";
			await see(both);
			await page.reload();
			await active();
			await see(both);
			await see(slot.model.id);
			await page.waitForNetworkIdle({ idleTime: 650, concurrency: 3 });
			await active();
			const text = await page.evaluate(() => document.body.innerText);
			assert.ok(text.includes(both));
			assert.doesNotMatch(text, /正文已开始|fixture-signature/);
			const shot = (mainBuild ? "classroom" : "release") + (official ? "-messages.png" : "-first-token.png");
			if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({
				path: resolve(process.env.LH_DSH_SCREENSHOTS, shot) as `${string}.png` });
			body.resolve();
			await see("正文已开始");
			await wait(1250);
			assert.ok(await page.evaluate(s => document.body.innerText.includes(s), both));
			finish.resolve();
			await see("正文已开始，已结束。");
			await page.waitForSelector('[data-testid="composer"] button[aria-label="发送"]');
			await page.reload();
			await see("正文已开始，已结束。");
			assert.equal(await page.$$(thinking).then(list => list.length), 1);
			if (await page.$eval(thinking, el => el.getAttribute("aria-expanded") === "false")) await page.click(thinking);
			await see(both);
			assert.equal(await page.evaluate(s => document.body.innerText.split(s).length - 1, both), 1);
			assert.equal(service.requests.length, 1, "reconnecting must not send twice");
		} finally {
			begin.resolve(); next.resolve(); body.resolve(); finish.resolve();
			await browser.close();
		}
	});
}

// Run against an actual desktop build. Every inference uses an ephemeral
// loopback provider, and the child never inherits real provider variables.
test("Windows DSH settings, live catalog and classroom use the same provider", { timeout: 120000 }, async t => {
	const advance = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	async function* reasoning() {
		yield { reasoning_content: "第一段测试内容" };
		await advance[0]!.promise;
		yield { reasoning_content: "，第二段测试内容" };
		await advance[1]!.promise;
		yield { content: "正文开头" };
		await advance[2]!.promise;
		yield { content: "，测试结束。" };
	}
	const grow = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	async function* afterConfirmation() {
		yield { reasoning_content: "确认后的思考" };
		await grow.promise;
		yield { reasoning_content: "\n\n" + "下一步的测试内容。".repeat(150) + "思考末尾" };
		await resume.promise;
		yield { content: "Now we can start." };
	}
	const check = { type: "check", nodeId: "add", question: "2 + 2?", explanation: "Two pairs.",
		options: [{ value: "four", label: "4" }, { value: "five", label: "5" }] };
	const fixture = await tutorFixture(t, n => n === 5
		? { name: "probe_done", input: { assessment: { strands: [{ strand: "Counting", assessment: "Ready for addition." }] } } }
		: n === 6 ? { name: "plan_init", input: { mermaid: "graph TD\ncount[Counting] --> add[Addition]" } }
		: n === 7 ? { name: "ask_user_question", reasoning: "整理第一步", text: "Check the route above.", input: { questions: [{
			id: "route", header: "Plan", question: "Ready?", options: ["Start", "Revise"].map(label => ({ label, description: label })),
		}] } }
		: n === 8 ? { stream: afterConfirmation() }
		: n === 9 ? { name: "quiz", input: check }
		: n === 10 ? { name: "quiz", input: { ...check, correctAnswer: "four" } }
		: n === 11 ? { name: "quiz", text: "A pair is a group of two. Count both pairs.", input: { ...check, correctAnswer: "four" } }
		: n === 4 ? { stream: reasoning() } : n === 2
		? { name: "ask_user_question", input: { questions: [{ id: "goal", header: "Goal", question: "What do you want to understand?",
			options: ["A specific topic in mind", "Something I've been struggling with", "Not sure yet — help me pick"].map(label => ({ label, description: label })) }] } }
		: n === 1 ? "Local tutor replied." : "Thanks for choosing.");
	const { endpoint, requests } = fixture;
	const { base, headers, api } = await desktopFixture(t, fixture, "app");
	const route = "/api/dsh-providers";
	assert.ok(!(await fetch(base + route)).ok);
	const panel = async (edit?: object): Promise<DshPanel> => (await api(route, edit)).json();
	const initial = await panel();
	assert.ok(initial.rows.some(r => r.id === "deepseek-official"));
	const provider = "lh-local";
	const edit = { provider, name: "Local Tutor", baseURL: endpoint, api: "openai-completions", models: ["tutor"], vision: true };
	const added = await panel({ action: "add", ...edit, revision: initial.revision, key: "local-fixture" });
	assert.ok(added.rows.some(r => r.id === provider && r.configured && r.custom));
	assert.doesNotMatch(JSON.stringify(added), /local-fixture/);
	const edited = await panel({ action: "edit", ...edit, name: "Local Test", revision: added.revision, key: "" });
	assert.ok(edited.rows.some(r => r.id === provider && r.name === "Local Test" && r.configured));
	const catalog = await (await api("/api/models")).json();
	assert.ok(catalog.models.some((m: { provider: string; id: string }) => m.provider === provider && m.id === "tutor"));
	assert.doesNotMatch(JSON.stringify(catalog), /127\.0\.0\.1|local-fixture/);
	const slot = { model: { provider, id: "tutor" } };
	await api("/api/settings/models", { strong: slot, cheap: slot, vision: slot }, "PUT");
	const { id } = await (await api("/api/chats", { title: "Local Test" })).json();
	await api("/api/chat", { chatId: id, input: { type: "text", text: "hi" } });
	assert.match(await (await api("/api/chats/" + id + "/stream")).text(), /\[DONE\]/);
	const record = await (await api("/api/chats/" + id)).json();
	assert.equal(record.messages.at(-1)?.content[0]?.text, "Local tutor replied.");
	assert.equal(requests[0]?.model, "tutor");
	if (process.env.LH_DSH_BROWSER_TEST === "1") {
		const { default: puppeteer } = await import("puppeteer-core");
		const browser = await puppeteer.launch({ headless: true, channel: "chrome", defaultViewport: { width: 1376, height: 960 } });
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(20000);
			await page.setRequestInterception(true);
			page.on("request", request => {
				if (new URL(request.url()).origin !== base) return void request.abort();
				void request.continue({ headers: { ...request.headers(), ...headers } });
			});
			await page.goto(base + "/chat/" + id);
			await page.waitForFunction(() => document.body.innerText.includes("Local tutor replied."));
			await page.waitForSelector('[data-testid="composer"] [contenteditable=true]', { visible: true });
			await page.waitForNetworkIdle({ idleTime: 600, concurrency: 3 });
			await page.locator('[data-testid="settings-entry"]').click();
			if (!await page.waitForSelector('[data-testid="settings-nav-keys"]', { visible: true, timeout: 2500 }).catch(() => null)) {
				await page.locator('[data-testid="settings-entry"]').click();
			}
			await page.waitForSelector('[data-testid="settings-nav-keys"]', { visible: true });
			await page.click('[data-testid="settings-nav-keys"]');
			await page.waitForFunction(() => document.querySelector(".dsh-panel")?.textContent?.includes("Local Test"));
			await page.waitForSelector(".dsh-card .dsh-dot");
			if (process.env.LH_DSH_SETTINGS_SCREENSHOT) await page.screenshot({ path: process.env.LH_DSH_SETTINGS_SCREENSHOT as `${string}.png` });
			await page.click(".dsh-add");
			await page.waitForSelector('.dsh-editor input[type="url"]');
			await page.goto(base + "/chat/" + id);
			await page.waitForFunction(() => document.body.innerText.includes("Local tutor replied."));
			const editor = '[data-testid="composer"] [contenteditable="true"]';
			await page.waitForSelector(editor, { visible: true });
			await page.click(editor);
			await page.keyboard.type("hi");
			await page.waitForSelector('[data-testid="composer"] button[aria-label="发送"]:enabled');
			await page.keyboard.press("Enter");
			const card = '[data-testid="dsh-clarification"]';
			await page.waitForSelector(card, { visible: true });
			await page.waitForFunction(() => /Waiting for input|等待回答/iu.test(document.body.innerText));
			await page.reload();
			await page.waitForSelector(card, { visible: true });
			assert.equal(await page.$$eval(card + ' input[type="radio"]', els => els.length), 3);
			await page.waitForFunction(() => /Waiting for input|等待回答/iu.test(document.body.innerText));
			if (process.env.LH_DSH_CARD_SCREENSHOT) await page.screenshot({ path: process.env.LH_DSH_CARD_SCREENSHOT as `${string}.png` });
			await page.click(card + ' input[type="radio"]');
			await page.locator(card + " > div:last-child > button:last-child:enabled").click();
			await page.waitForFunction(() => document.body.innerText.includes("Thanks for choosing."));
			assert.equal(requests.length, 3);
			await page.waitForSelector(card, { hidden: true, timeout: 3500 });
			await page.click(editor);
			await page.keyboard.type("live");
			await page.waitForSelector('[data-testid="composer"] button[aria-label="发送"]:enabled');
			await page.keyboard.press("Enter");
			const thinking = '[data-testid="agent-thinking"]';
			await page.waitForFunction(() => document.body.innerText.includes("live"));
			await page.waitForSelector(thinking, { visible: true });
			await page.waitForFunction(() => document.body.innerText.includes("第一段测试内容"));
			assert.equal(await page.$$eval(thinking, els => els.length), 1);
			await page.click(thinking);
			assert.equal(await page.$eval(thinking, el => el.getAttribute("aria-expanded")), "false");
			advance[0]!.resolve();
			await wait(650);
			assert.equal(await page.$eval(thinking, el => el.getAttribute("aria-expanded")), "false", "later deltas must respect a manual collapse");
			await page.click(thinking);
			await page.waitForFunction(() => document.body.innerText.includes("第一段测试内容，第二段测试内容"));
			assert.ok(!await page.evaluate(() => document.body.innerText.includes("正文开头")));
			if (process.env.LH_DSH_LIVE_SCREENSHOT) await page.screenshot({ path: process.env.LH_DSH_LIVE_SCREENSHOT as `${string}.png` });
			await page.reload();
			await page.waitForSelector(thinking + '[aria-expanded="true"]', { visible: true });
			await page.waitForFunction(() => document.body.innerText.includes("第一段测试内容，第二段测试内容"));
			advance[1]!.resolve();
			await page.waitForFunction(() => document.body.innerText.includes("正文开头"));
			await wait(1300);
			assert.ok(await page.evaluate(() => document.body.innerText.includes("第一段测试内容，第二段测试内容")));
			advance[2]!.resolve();
			await page.waitForFunction(() => document.body.innerText.includes("测试结束。"));
			await page.reload();
			await page.waitForFunction(() => document.body.innerText.includes("测试结束。"));
			assert.equal(await page.$$eval(thinking, els => els.length), 1);
			if (await page.$eval(thinking, el => el.getAttribute("aria-expanded") === "false")) await page.click(thinking);
			await page.waitForFunction(() => document.body.innerText.includes("第一段测试内容，第二段测试内容"));
			assert.equal(requests.length, 4);
			await page.click(editor);
			await page.keyboard.type("show plan");
			await page.keyboard.press("Enter");
			const map = '[data-testid="plan-block-full"]';
			const assertPlan = async () => {
				await page.waitForSelector(map + ' [data-testid="plan-node-add"]', { visible: true });
				assert.equal(await page.$$eval(map, els => els.length), 1);
			};
			await page.waitForSelector(card, { visible: true });
			await assertPlan();
			await page.reload();
			await page.waitForSelector(card, { visible: true });
			await assertPlan();
			await page.click(map);
			await page.waitForSelector('[data-testid="plan-popup"] [data-testid="plan-node-count"]', { visible: true });
			await page.click('[data-testid="plan-popup-close"]');
			await page.click(card + ' input[type="radio"]');
			await page.locator(card + " > div:last-child > button:last-child:enabled").click();
			await page.waitForFunction(() => document.body.innerText.includes("确认后的思考"));
			await assertPlan();
			// The previous response also contained reasoning. Growing the new
			// trace must never move it ahead of the previous conclusion, even
			// when reconnecting to the full live draft midway through a step.
			const assertOrder = async () => {
				await page.waitForFunction(() => document.body.innerText.includes("思考末尾"));
				assert.ok(await page.evaluate(() => {
					const text = document.body.innerText;
					const start = text.indexOf("Check the route above.");
					return start >= 0 && text.indexOf("确认后的思考") > start &&
						text.indexOf("思考末尾") > text.indexOf("确认后的思考");
				}));
			};
			grow.resolve();
			await assertOrder();
			await page.reload();
			await assertOrder();
			resume.resolve();
			await page.waitForFunction(() => document.body.innerText.includes("Now we can start."));
			await page.reload();
			await assertPlan();
			await page.locator(editor).click();
			await page.keyboard.type("teach addition");
			await page.keyboard.press("Enter");
			await page.waitForFunction(() => document.body.innerText.includes("A pair is a group of two."));
			await page.waitForSelector('[data-testid="teach-check-reveal"]', { visible: true });
			assert.equal(requests.length, 11);
			assert.match(JSON.stringify(requests[10]?.messages), /No visible lesson text/);
			assert.equal(await page.$$eval('[data-testid="missing-passage"]', els => els.length), 0);
			const graph = await (await api("/api/graph")).json();
			const prefix = "plan:" + id + ":";
			assert.deepEqual(graph.courseTopics[prefix + "count"], []);
			assert.ok(graph.edges.some((edge: { from: string; to: string }) => edge.from === prefix + "count" && edge.to === prefix + "add"));
			assert.ok(!graph.chains.length);
			await page.goto(base + "/chat/new?mode=practice");
			await page.locator('[data-testid="practice-props-chip"]').click();
			const overlay = '[data-testid="chain-table-overlay"]';
			await page.waitForSelector(overlay, { visible: true });
			assert.equal(await page.$eval(overlay, el => getComputedStyle(el).backdropFilter), "none");
			await page.locator('[data-testid="cluster-toggle-' + id + '"]').click();
			await page.locator('[data-testid="chain-checkbox-plan:' + id + ':add"]').click();
			await page.locator('[data-testid="chain-practice-done"]').click();
			await page.waitForFunction(() => document.body.innerText.includes("已选 1 个知识点"));
		} finally { grow.resolve(); resume.resolve(); for (const gate of advance) gate.resolve(); await browser.close(); }
	}
	const removed = await panel({ action: "remove", provider, revision: edited.revision });
	assert.ok(!removed.rows.some(r => r.id === provider));
});

test("DSH prices distinguish direct catalog entries, routed references and ambiguous aliases", () => {
	assert.equal(dshQuote("deepseek-official", "deepseek-flash"), undefined);
	assert.equal(dshQuote("magpie", "auto/deepseek-v4.1-flash-free")?.source, "free-label");
	assert.equal(dshQuote("magpie", "auto/hy4-flash-free")?.source, "free-label");
	assert.equal(dshQuote("opencode-go", "beam-contributor")?.quotes[0]?.input, 0);
	assert.equal(dshQuote("arena", "claude-sonnet-5-5")?.source, "reference");
	assert.ok(dshQuote("magpie-responses", "auto/deepseek-v4.1-flash")?.quotes.some(q => q.input > 0));
	assert.deepEqual(dshQuote("magpie-responses", "tianyuai/deepseek-v4.1-flash", "DeepSeek V4.1 Flash · tianyuai"),
		dshQuote("magpie-responses", "auto/deepseek-v4.1-flash"));
	assert.equal(dshQuote("arena", "private/claude-sonnet-5-5"), undefined);
	assert.equal(dshQuote("arena", "not-a-free-trial"), undefined);
});

test("packaged picker resolves the routed Flash model without changing its ID or billing", { timeout: 60000 }, async t => {
	const fixture = await tutorFixture(t, () => undefined);
	const { api } = await desktopFixture(t, fixture);
	const provider = "magpie-responses", id = "tianyuai/deepseek-v4.1-flash";
	const route = "/api/dsh-providers";
	const { revision } = await (await api(route)).json();
	await api(route, { action: "add", provider, revision, name: "Local", api: "openai-completions",
		baseURL: fixture.endpoint, key: "fixture-key", models: [id], modelDetails: [{ id, name: "DeepSeek V4.1 Flash · tianyuai" }] });
	const catalog = await (await api("/api/models")).json();
	const row = catalog.models.find((m: { provider: string; id: string }) => m.provider === provider && m.id === id);
	assert.equal(row?.dshQuote?.source, "reference");
	assert.deepEqual(row.dshQuote, dshQuote(provider, "deepseek-v4.1-flash"));
	assert.equal(row.cost, null);
	assert.equal(fixture.requests.length, 0);
});

test("provider discovery and per-model settings survive a DSH restart", { timeout: 60000 }, async t => {
	const { home, env } = await tutorFixture(t, () => undefined);
	const calls: string[] = [];
	const server = createServer((req, res) => {
		calls.push(req.url + " " + req.headers.authorization);
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ data: [{ id: "example", name: "Example", context_length: 128000, max_tokens: 8000, private: "omit-me" }] }));
	}).listen(0, "127.0.0.1");
	t.after(() => { server.close(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const root = resolve(process.env.LH_DSH_SMOKE_SERVER ?? ".next", "dsh");
	const launch = () => startClassroom({
		cwd: home, node: resolve(root, "node.exe"), entry: resolve(root, "worker.ts"),
		env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" },
	});
	let app = launch();
	try {
		const { revision } = await app.providers({ action: "list" });
		const baseURL = "http://127.0.0.1:" + address.port + "/v1";
		const route = { provider: "local-demo", api: "openai-completions", baseURL, key: "fixture-key", revision };
		const draft = await app.providers({ ...route, action: "discover", existing: false });
		assert.deepEqual(draft.discovered, [{ id: "example", name: "Example", contextWindow: 128000, maxTokens: 8000 }]);
		const details = [{ ...draft.discovered![0]!, input: ["text" as const, "image" as const], reasoningEfforts: { off: null, high: "high" } },
			{ id: "example-lite", input: ["text" as const], reasoningEfforts: false as const }];
		const edit = { ...route, name: "Local", models: details.map(m => m.id), modelDetails: details, vision: true };
		const saved = await app.providers({ ...edit, action: "add", retryPolicy: { mode: "normal", maxRetries: 2,
			retryableCodes: ["SERVER"], backoff: { initialDelayMs: 800, maxDelayMs: 6000, jitterRatio: 0.2 } } });
		assert.doesNotMatch(JSON.stringify(saved), /fixture-key|omit-me/);
		const discovery = { ...route, action: "discover" as const, existing: true, revision: saved.revision, key: "" };
		await app.providers(discovery);
		await assert.rejects(app.providers({ ...discovery, baseURL: baseURL + "/changed" }));
		assert.deepEqual(calls, ["/v1/models Bearer fixture-key", "/v1/models Bearer fixture-key"]);
		await app.close();
		app = launch();
		const panel = await app.providers({ action: "list" });
		const row = panel.rows.find(r => r.id === route.provider);
		assert.deepEqual(row?.modelDetails, details);
		assert.equal(row?.retryPolicy?.maxRetries, 2);
		const catalog = (await app.catalog()).filter(m => m.provider === route.provider);
		assert.ok(catalog.find(m => m.id === "example")?.efforts.includes("high"));
		assert.deepEqual(catalog.find(m => m.id === "example-lite")?.input, ["text"]);
		const update = { ...edit, action: "edit" as const, revision: panel.revision, key: "" };
		await assert.rejects(app.providers({ ...update, modelDetails: [{ ...details[0]!, maxTokens: -1 }, details[1]!] }));
		const reset = await app.providers({ ...update, retryPolicy: null });
		assert.equal(reset.rows.find(r => r.id === route.provider)?.retryPolicy, undefined);
	} finally { await app.close(); }
});
