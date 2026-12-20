import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { RetestDetail, RetestItem, RetestPage, RetestStatus } from "../../src/core/dsh-workspace.ts";
import { buildAnswer, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const order = {
	question: "同一条支付事件再次送达，怎样避免重复入账？",
	details: "订单 A17 的扣款已入账，但确认消息在传输时丢失。",
	options: [
		{ value: "key", label: "用唯一事件号去重" },
		{ value: "delay", label: "延长重试间隔" },
		{ value: "new", label: "每次重试都新建记录" },
	],
	correctAnswer: "key",
	explanation: "数据库唯一约束能让同一事件只入账一次。延迟重试无法防止重复写入。",
};
const batch = {
	question: "哪些做法能让失败批次安全重试？",
	details: "前十条记录已写入，第十一条失败。",
	options: [
		{ value: "upsert", label: "按业务键更新或插入" },
		{ value: "skip", label: "跳过失败记录" },
		{ value: "rollback", label: "失败时回滚整个事务" },
	],
	multiSelect: true, correctAnswer: ["upsert", "rollback"],
	explanation: "可以确保重复写入的效果相同，也可以先回滚本次写入再重试。",
};
const recall = {
	question: "消费进度应该在什么时候提交？",
	details: "程序可能在保存订单和提交游标之间退出。",
	correctAnswer: "先持久化业务结果，再提交游标。崩溃后的重复消费需要幂等处理。",
};

// Write only to the isolated profile created by desktopFixture. Use the real
// display-order snapshot and grading format, including a shuffled answer key.
function evidence() {
	let time = Date.now() - 60_000;
	function pair(id: string, name: string, input: object, details: object) {
		return [
			{ role: "assistant", id: "pose-" + id, timestamp: ++time, api: "openai-completions", provider: "local-retest", model: "tutor",
				stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: input }],
				usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
			{ role: "toolResult", id: "grade-" + id, timestamp: ++time, toolCallId: id, toolName: name, content: [], isError: false, details },
		];
	}
	function quiz(id: string, q: typeof order | typeof batch, selected: string) {
		const multi = Array.isArray(q.correctAnswer);
		const { options, optionOrder } = questionDisplayOptions(q.options, "quiz", multi, id);
		const details = buildAnswer({ id, question: q.question, kind: "quiz", mode: multi ? "multi-select" : "single-select",
			options, optionOrder, correctIndices: resolveCorrect(q.correctAnswer, options).indices, explanation: q.explanation,
			createdAt: new Date(time).toISOString() }, { values: [selected], confidence: 70 }, "probe");
		return pair(id, "probe", q, details);
	}
	return [
		...quiz("solved", { ...order, question: "已独立完成的旧题" }, "key"),
		...pair("recall", "recall", recall, { kind: "explain", questionText: recall.question, dontKnow: true, answers: [],
			committed: recall.correctAnswer, answeredAt: new Date(time).toISOString() }),
		...quiz("multiple", batch, "upsert"),
		...quiz("choice", order, "delay"),
	];
}

test("DSH retest keeps question context and drafts, distinguishes assisted from independent work and survives restart", {
	timeout: 150_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const fixture = await tutorFixture(t, () => "已收到变式请求。");
	const { base, headers, api, select, data, workspace, restart } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "消息队列"), other = resolve(fixture.home, "其他课程");
	await mkdir(folder);
	await mkdir(other);
	const elsewhere = await select(await realpath(other));
	const space = await select(await realpath(folder));
	const provider = "local-retest";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "本机课堂", api: "openai-completions",
		models: ["tutor"], baseURL: fixture.endpoint, key: "local-fixture" });
	const slot = { model: { provider, id: "tutor" } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	const seed = async (title: string, workspaceId: string) => {
		const { id } = await (await api("/api/chats", { title, workspace: { space: workspaceId, mode: "learn" } })).json();
		const path = resolve(data, "chats", id + ".json");
		const record = JSON.parse(await readFile(path, "utf8"));
		await writeFile(path, JSON.stringify({ ...record, messages: evidence() }));
		return { id, path };
	};
	await seed("其他工作区的同一道题", elsewhere.id);
	const { id: course, path: source } = await seed("消息重试与幂等", space.id);
	await workspace({ action: "switch", space: space.id });
	const original = JSON.parse(await readFile(source, "utf8")).messages;
	const list = (status: RetestStatus) => workspace<RetestPage>({ action: "retest-list", space: space.id, status });
	const detail = (id: string) => workspace<RetestDetail>({ action: "retest-detail", space: space.id, course, id });
	const initial = await list("pending");
	assert.deepEqual(initial.counts, { pending: 3, passed: 0, skipped: 0 });
	assert.equal((await workspace<RetestPage>({ action: "retest-list" })).total, 6);
	const find = (question: string) => {
		const item = initial.items.find(i => i.preview === question);
		assert.ok(item, "Missing original question " + question);
		return item;
	};
	const single = find(order.question), multi = find(batch.question), free = find(recall.question);
	const first = await detail(single.id), second = await detail(multi.id);
	assert.equal(first.context, order.details);
	assert.equal(first.previous, order.options[1]!.label);
	assert.equal(first.correct?.length, 1);
	const key = first.correct![0]!;
	assert.notEqual(key, 0, "fixture must exercise a shuffled key");
	assert.equal(first.options![key], order.options[0]!.label);
	assert.equal(second.correct?.length, 2);

	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1390, height: 900 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(15_000);
		const errors: string[] = [];
		page.on("pageerror", err => errors.push(String(err).slice(0, 240)));
		await page.setRequestInterception(true);
		page.on("request", request => {
			if (new URL(request.url()).origin !== base) return void request.abort();
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const capture = async (name: string) => {
			const out = process.env.LH_DSH_SCREENSHOTS;
			if (!out) return;
			await mkdir(out, { recursive: true });
			await page.evaluate(async () => { await document.fonts.ready; });
			await page.screenshot({ path: resolve(out, "retest-" + name + ".png") as `${string}.png` });
		};
		const dialog = '[data-testid="dsh-retest-dialog"]';
		const control = (name: string) => dialog + ' [data-testid="retest-' + name + '"]';
		const row = (item: RetestItem) => dialog + ' [data-retest-id="' + item.id + '"]';
		const action = (name: string) => page.locator(control(name)).click();
		const visible = (name: string) => page.waitForSelector(control(name), { visible: true });
		const tab = (status: RetestStatus) => page.locator(dialog + ' [data-retest-status="' + status + '"]').click();
		const contents = () => page.$eval(dialog, el => (el as HTMLElement).innerText);
		const open = async () => {
			await page.locator('[data-testid="dsh-retest"]').click();
			await page.waitForSelector(dialog, { visible: true });
			await action("offline");
		};
		const selectRow = async (item: RetestItem) => {
			await page.locator(row(item)).click();
			await page.waitForSelector(row(item) + '[aria-current=true]');
			await visible("source");
		};
		const answer = (text: string) => page.locator(control("answer")).fill(text);
		const option = (index: number) => dialog + ' [data-retest-option="' + index + '"]';
		const choose = (index: number) => page.locator(option(index)).click();
		const pending = (item: RetestItem, label: string) => page.waitForFunction((selector, text) =>
			document.querySelector(selector)?.textContent?.includes(text), {}, row(item), label);
		const closed = () => page.waitForSelector(dialog, { hidden: true });
		const counts = (expected: number[]) => page.waitForFunction((root, values) => {
			const totals = [...document.querySelectorAll(root + " [data-retest-status] span")];
			return totals.length === values.length && totals.every((el, i) => el.textContent === String(values[i]));
		}, {}, dialog, expected);
		const compare = async (value: string) => {
			await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent?.includes(text),
				{}, control("compare"), value);
		};
		const draft = () => page.$eval(control("answer"), el => (el as HTMLTextAreaElement).value);
		await page.goto(base + "/chat/new");
		await open();
		await counts([3, 0, 0]);
		await page.waitForFunction(selector => document.activeElement === document.querySelector(selector) && !!document.activeElement, {}, control("answer"));
		const search = dialog + " input[type=search]";
		await page.locator(search).fill("消费进度");
		await counts([1, 0, 0]);
		assert.ok(await page.$eval(search, el => el === document.activeElement), "reading a search result should not move the cursor out of search");
		await page.keyboard.down("Control");
		await page.keyboard.press("KeyA");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await counts([3, 0, 0]);
		await selectRow(single);
		await visible("answer");
		await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, control("answer"));
		assert.ok((await contents()).includes(order.details));
		assert.equal(await page.$(option(0)), null);
		assert.ok(!(await contents()).includes(order.explanation));
		await capture("question");
		const unsaved = "先检查是否已处理这笔订单";
		await answer(unsaved);
		await action("variant"); await visible("cancel-variant");
		const preview = await page.$eval(dialog + " textarea", el => (el as HTMLTextAreaElement).value);
		assert.ok(preview.includes(order.question));
		assert.ok(!preview.includes(order.options[0]!.label) && !preview.includes(unsaved), "draft preview must not reveal choices or private work");
		await action("cancel-variant"); await visible("answer");
		assert.equal(await draft(), unsaved);
		await selectRow(free);
		await visible("answer");
		assert.ok((await contents()).includes(recall.details));
		await selectRow(single);
		await visible("answer");
		assert.equal(await draft(), unsaved);
		await action("close"); await closed();
		assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(unsaved));
		await open(); await selectRow(single); await visible("answer");
		assert.equal(await draft(), "", "unsaved drafts must not outlive the dialog");

		await action("reveal");
		await page.waitForSelector(option(0), { visible: true });
		assert.deepEqual(await page.$$eval(dialog + " [data-retest-option]", els => els.map(el => (el as HTMLInputElement).type)),
			["radio", "radio", "radio"]);
		await choose(first.options!.indexOf(order.options[1]!.label));
		await action("check");
		await visible("revise");
		assert.equal(await page.$(control("compare")), null);
		assert.ok(!(await contents()).includes(order.explanation), "first error should invite revision without giving away the answer");
		await pending(single, "仍需复测");
		assert.equal((await detail(single.id)).last?.outcome, "incorrect");
		await capture("revise");
		await choose(key); await action("check");
		await compare(order.explanation);
		await compare(order.options[1]!.label);
		await pending(single, "借助提示");
		assert.equal((await detail(single.id)).last?.outcome, "assisted");
		await capture("assisted");
		await action("retry");
		assert.equal(await page.$(option(0)), null, "independent retry must hide hints");
		await answer("用唯一事件号"); await action("check");
		await visible("assess-fail");
		await compare("用唯一事件号");
		await action("assess-fail");
		await pending(single, "仍需复测");
		await action("retry");
		await answer(order.options[0]!.label);
		await page.focus(control("answer"));
		await page.keyboard.press("Enter");
		await counts([2, 1, 0]);
		await compare("本次作答");
		await compare(order.explanation);
		assert.equal((await detail(single.id)).last?.outcome, "independent");
		assert.equal(await page.$(row(single)), null);
		await capture("independent");

		// Selection-dependent multi-select questions keep all choices visible.
		await selectRow(multi); await visible("answer");
		assert.equal(await page.$(control("reveal")), null);
		assert.equal((await page.$$(dialog + ' input[type="checkbox"][data-retest-option]')).length, 3);
		await choose(second.correct![0]!); await action("check");
		await visible("revise");
		await action("explanation"); await compare(batch.explanation);
		assert.equal((await detail(multi.id)).last?.outcome, "incorrect");
		await action("retry");
		for (const index of second.correct!) await choose(index);
		await action("check"); await counts([1, 2, 0]);
		assert.equal((await detail(multi.id)).last?.outcome, "independent");

		await action("next"); await visible("answer");
		await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, control("answer"));
		assert.ok((await contents()).includes(recall.details));
		await answer("跳过时不保存的半句");
		await action("skip"); await counts([0, 2, 1]);
		assert.equal((await detail(free.id)).last?.answer, undefined);
		await tab("skipped"); await selectRow(free);
		await capture("skipped");
		await action("close"); await closed();
		assert.equal(fixture.requests.length, 0);

		// Wipe browser-local state and replace the host. Saved results must
		// come from the isolated desktop profile, never the browser cache.
		await page.evaluate(() => localStorage.clear());
		await page.goto("about:blank");
		await restart();
		await page.goto(base + "/chat/new");
		await open(); await counts([0, 2, 1]);
		await tab("skipped"); await selectRow(free); await visible("answer");
		assert.equal(await draft(), "");
		const own = "先保存业务结果，成功之后再提交消费进度。";
		await answer(own); await action("check");
		await compare(recall.correctAnswer);
		await visible("assess-pass");
		await capture("self-assess");
		await action("assess-fail"); await counts([1, 2, 0]);
		await tab("pending"); await selectRow(free);
		await compare(own);
		await action("retry"); await answer(own + "重复处理也要保证幂等。"); await action("check");
		await action("assess-pass"); await counts([0, 3, 0]);
		assert.equal((await detail(free.id)).last?.outcome, "independent");
		await tab("passed"); await selectRow(single); await compare(order.explanation);
		await page.setViewport({ width: 760, height: 640 });
		await visible("variant");
		assert.ok(await page.$eval(dialog, el => el.scrollWidth <= el.clientWidth + 1), "narrow dialog must not overflow horizontally");
		await capture("passed-compact");
		await page.setViewport({ width: 1390, height: 900 });
		await action("source"); await closed();
		await page.waitForFunction((id, message) => location.pathname === "/chat/" + id
			&& document.getElementById("message-" + message) !== null, {}, course, single.messageId);
		await open(); await tab("passed"); await selectRow(single);
		await action("variant");
		const variant = dialog + " textarea";
		await page.waitForSelector(control("send") + ":enabled", { visible: true });
		const prompt = await page.$eval(variant, el => (el as HTMLTextAreaElement).value);
		assert.ok(prompt.includes(order.details) && prompt.includes(order.question));
		assert.ok(!prompt.includes(order.explanation) && !prompt.includes(own));
		await capture("variant");

		// Verify the stored source has not been rewritten by local practice.
		assert.deepEqual(JSON.parse(await readFile(source, "utf8")).messages, original);
		assert.equal(fixture.requests.length, 0, "retesting original questions needs no model calls");
		const variantRequest = "请把扣款场景换成库存扣减。";
		// Puppeteer assigns long strings directly to .value, bypassing the
		// controlled editor's change handler. Append as a learner would.
		await page.focus(variant);
		await page.keyboard.down("Control");
		await page.keyboard.press("End");
		await page.keyboard.up("Control");
		await page.keyboard.sendCharacter("\n" + variantRequest);
		assert.equal(await page.$eval(variant, el => (el as HTMLTextAreaElement).value), prompt + "\n" + variantRequest);
		const [creation] = await Promise.all([
			page.waitForRequest(request => request.url() === base + "/api/chats" && request.method() === "POST"),
			action("send"),
		]);
		await closed();
		const birth = JSON.parse(creation.postData()!);
		assert.equal(birth.title, "变式练习 · " + order.question);
		assert.equal(Object.hasOwn(birth, "openingText"), false);
		assert.equal(birth.kind, "practice");
		assert.equal(birth.workspace.space, space.id);
		await page.waitForFunction(id => location.pathname.startsWith("/chat/") && location.pathname !== "/chat/" + id
			&& document.body.innerText.includes("已收到变式请求。"), {}, course);
		assert.ok(fixture.requests.some(req => JSON.stringify(req.messages).includes(variantRequest)));
		assert.deepEqual(JSON.parse(await readFile(source, "utf8")).messages, original);
		assert.deepEqual(errors, []);
	} finally { await browser.close(); }
});
