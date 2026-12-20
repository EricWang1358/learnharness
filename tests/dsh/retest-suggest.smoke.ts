import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { RetestItem, RetestPage } from "../../src/core/dsh-workspace.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const goal = "从错题里挑 3 道中等难度的简答题，重点考工具调用失败后的处理。";
const scope = "选了 3 道简答题，分别考查失败判断、重复扣款和限流后的重试。";
const retry = "从这些简答题里挑一道考我，优先选和重试有关的。";
const unrelated = "在这些错题里找一道微分方程的简答题。";
const empty = "当前筛出的简答题里没有涉及微分方程的题目。";
const first = "工具已执行扣款，但响应超时。再次调用时如何避免重复扣款？";
const provider = "local-suggest";
const courseTitle = "AI Agent 的工具调用与异常恢复";
const solution = "为同一笔业务复用幂等键，并由服务端保存处理结果。";
const attempt = "我之前选择直接重新扣款。";
const verdict = "原课提示过需要检查交易状态。";
const pathMarker = "original-workbook";
const date = (i: number) => "2026-12-" + (19 - Math.floor(i / 14));

function statement(i: number) {
	const number = "### 第 " + (i + 1) + " 题 · ";
	if (i % 2) return number + "简单·单选题\n\n工具返回 429 后，等待 " + (i + 1) + " 秒再发起请求属于哪种策略？" +
		(i === 41 ? " 参见 D:\\" + pathMarker + "\\tool.pdf" : "") + "\n\nA. 延迟重试\nB. 立即重试";
	const prompts: Record<number, string> = {
		0: "调用工具时，如何区分连接超时和业务失败？",
		2: first,
		4: "调用失败后立即连续重试，对下游服务有什么影响？",
		30: "工具返回限流提示，应该如何决定下一次重试的时间？",
	};
	return number + "中等·简答题\n\n" + (prompts[i] ?? "任务 " + (i + 1) + " 在等待工具结果时中断，恢复前应先核实什么？");
}

function evidence() {
	const messages: object[] = [];
	for (let i = 41; i >= 0; i--) {
		let timestamp = Date.parse(date(i) + "T12:00:00") - i * 1000;
		function call(name: string, args: object) {
			const id = name + i;
			messages.push(
				{ role: "assistant", id: "pose-" + id, timestamp: ++timestamp, api: "openai-completions", provider, model: "tutor",
					stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }],
					usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
				{ role: "toolResult", id: "result-" + id, timestamp: ++timestamp, toolCallId: id, toolName: name, content: [], isError: false, details: {} },
			);
		}
		call("problem", { mode: "recall", statement: statement(i), modelSolution: solution });
		messages.push({ role: "custom", id: "work-" + i, timestamp: ++timestamp, customType: "practice-thinking",
			content: "Your thinking:\n" + attempt, display: true, details: { problemCallId: "problem" + i, text: attempt } });
		call("conclude", { outcome: "solvedWithHints", retest: true, rung: "R1", missClass: "careless", verdict });
	}
	return messages;
}

type Request = Awaited<ReturnType<typeof tutorFixture>>["requests"][number];
function verifyCandidates(request: Request, text: string, items: RetestItem[]) {
	assert.equal(request.model, "tutor");
	assert.ok(!request.tools?.length);
	const sent = JSON.stringify(request.messages);
	for (const value of [attempt, solution, verdict, pathMarker, courseTitle, items[0]!.course, ...items.map(item => item.id)]) {
		assert.ok(!sent.includes(value), "Suggestions must omit private data: " + value);
	}
	const turns = request.messages as { role: string; content: string | { text?: string }[] }[];
	const body = turns.filter(turn => turn.role === "user").flatMap(({ content }) =>
		typeof content === "string" ? [content] : content.map(part => part.text)).find(value => value?.includes('"candidates"'));
	assert.ok(body, "Expected a single prompt with numbered candidates");
	const payload = JSON.parse(body);
	assert.deepEqual(Object.keys(payload).sort(), ["candidates", "goal", "today"]);
	assert.equal(payload.goal, text);
	assert.match(payload.today, /^\d{4}-\d{2}-\d{2}$/);
	assert.equal(payload.candidates.length, items.length);
	for (const [index, item] of items.entries()) {
		const row = payload.candidates[index];
		assert.ok(Object.keys(row).every(key => ["id", "kind", "preview", "format", "date"].includes(key)));
		assert.equal(row.id, index + 1);
		assert.equal(row.kind, item.kind);
		assert.ok(row.preview.startsWith(item.preview.split("参见")[0]!.trim()));
		const local = new Date(item.time!);
		assert.equal(row.date, [local.getFullYear(), local.getMonth() + 1, local.getDate()].map(n => String(n).padStart(2, "0")).join("-"));
	}
}

test("DSH suggests mistakes only on request, lets the learner edit before starting, and preserves manual picks on failure", {
	timeout: 150_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const fixture = await tutorFixture(t, index => {
		const request = fixture.requests[index - 1]!;
		if (request.tools?.some(tool => tool.function.name === "problem")) {
			return { name: "problem", input: { mode: "recall", statement: statement(2), modelSolution: solution } };
		}
		if (index === 1) return JSON.stringify({ scope, ids: [31, 1, 3] });
		if (index === 3) return JSON.stringify({ scope: "不应显示的无效结果", ids: [99] });
		return JSON.stringify({ scope: empty, ids: [] });
	});
	const { base, headers, api, send, select, data, workspace, workspacePath } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "八股项目");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "本机课堂", api: "openai-completions",
		models: ["tutor", "other"], baseURL: fixture.endpoint, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } }, cheap: { model: { provider, id: "other" } } }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	const { id: course } = await (await api("/api/chats", { title: courseTitle, kind: "practice", workspace: { space: space.id, mode: "learn" } })).json();
	const source = resolve(data, "chats", course + ".json");
	const record = JSON.parse(await readFile(source, "utf8"));
	const original = evidence();
	await writeFile(source, JSON.stringify({ ...record, messages: original }));
	await workspace({ action: "switch", space: space.id });
	const { items, selectable } = await workspace<RetestPage>({ action: "retest-list", space: space.id, limit: 100 });
	assert.equal(items.length, 42);
	assert.ok(items[2]!.preview.includes(first));
	const request = { action: "retest-suggest", space: space.id, status: "pending", query: "", from: "", to: "",
		goal, language: "zh", expected: selectable };
	// If another window added or replaced a question after the dialog opened,
	// never let the server silently send that question to the model.
	for (const expected of [selectable.slice(1), [...selectable.slice(0, -1), { course, id: "0".repeat(64) }]]) {
		const stale = await send(workspacePath, { ...request, expected });
		assert.equal(stale.status, 409);
		assert.match((await stale.json()).error, /刷新/);
		assert.equal(fixture.requests.length, 0);
	}

	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1500, height: 960 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(20_000);
		const suggestions: unknown[] = [];
		const created: { kind: string; workspace: { space: string; mode: string }; retestBatch: unknown }[] = [];
		const sent: { type: string; text: string }[] = [];
		const errors: string[] = [];
		page.on("pageerror", error => errors.push(String(error).slice(0, 240)));
		await page.setRequestInterception(true);
		page.on("request", request => {
			const url = new URL(request.url());
			if (url.origin !== base) return void request.abort();
			if (request.method() === "POST") {
				if (url.pathname === "/api/chats") created.push(JSON.parse(request.postData()!));
				if (url.pathname === "/api/chat") sent.push(JSON.parse(request.postData()!).input);
				if (url.pathname === workspacePath) {
					const body = JSON.parse(request.postData()!);
					if (body.action === "retest-suggest") suggestions.push(body);
				}
			}
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const capture = async (name: string) => {
			const out = process.env.LH_DSH_SCREENSHOTS;
			if (!out) return;
			await mkdir(out, { recursive: true });
			await page.evaluate(async () => { await document.fonts.ready; });
			await page.screenshot({ path: resolve(out, "suggest-" + name + ".png") as `${string}.png` });
		};
		const dialog = '[data-testid="dsh-retest-dialog"]';
		const control = (name: string) => dialog + ' [data-testid="retest-' + name + '"]';
		const check = (i: number) => dialog + ' [data-retest-select="' + items[i]!.id + '"]';
		const click = (selector: string) => page.locator(selector).click();
		const contains = (selector: string, text: string) => page.waitForFunction((s, v) =>
			document.querySelector(s)?.textContent?.includes(v), {}, selector, text);
		const selected = (n: number) => page.waitForFunction((s, count) =>
			document.querySelector(s)?.textContent?.match(/\d+/)?.[0] === String(count), {}, control("selected"), n);
		const counts = (asked: number, lessons: number) => {
			assert.equal(suggestions.length, asked);
			assert.equal(created.length, lessons);
			assert.equal(sent.length, lessons);
			assert.equal(fixture.requests.length, asked + lessons, "Only explicit suggestions and confirmed starts may call the tutor");
		};
		const editor = '[data-testid="composer"] [contenteditable="true"]';
		await page.goto(base + "/chat/new?mode=practice");
		await page.waitForSelector('[data-testid="dsh-access"]', { visible: true });
		await click(editor);
		await page.keyboard.sendCharacter(goal);
		await page.waitForSelector('[data-testid="practice-retest-ask"]', { visible: true });
		await capture("practice");
		await click('[data-testid="practice-retest-ask"]');
		await page.waitForSelector(control("goal"), { visible: true });
		assert.equal(await page.$eval(control("goal"), el => (el as HTMLTextAreaElement).value), goal);
		await page.waitForSelector(control("suggest") + ":enabled", { visible: true });
		await selected(0);
		await capture("confirm");
		counts(0, 0);
		await click(control("suggest"));
		await contains(control("scope"), scope);
		await contains(control("start"), "确认并开练");
		await selected(3);
		counts(1, 0);
		assert.deepEqual(suggestions[0], request);
		verifyCandidates(fixture.requests[0]!, goal, items);
		assert.equal(await page.$eval(control("order"), el => (el as HTMLButtonElement).value), "list");
		await page.waitForSelector(check(0) + ":checked");
		await page.waitForSelector(check(2) + ":checked");
		const proposed = dialog + " .ds-retest-suggestions";
		assert.deepEqual(await page.$$eval(proposed + " button", els => els.map(el => el.textContent)),
			[0, 2, 30].map(i => items[i]!.preview));
		await capture("recommended");
		// Expanding dates and recommendations must never push confirmation
		// behind the bottom of the dialog, even in a short, narrow window.
		await page.setViewport({ width: 350, height: 667 });
		await click(control("dates"));
		await page.waitForSelector(control("from"), { visible: true });
		for (const name of ["order", "start"]) {
			assert.ok(await page.$eval(control(name), el => {
				const r = el.getBoundingClientRect();
				const frame = el.closest(".ds-retest")!.getBoundingClientRect();
				return r.bottom <= frame.bottom && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
			}), name + " should remain completely visible");
		}
		await capture("compact");
		await click(control("dates"));
		await page.setViewport({ width: 1500, height: 960 });
		await click(proposed + " > div:last-child button");
		await contains(control("preview"), "如何决定下一次重试的时间");
		await selected(3);
		await click(dialog + " .ds-retest-pages button:last-child");
		await page.waitForSelector(check(30) + ":checked");
		await click(dialog + " .ds-retest-pages button:first-child");
		await page.waitForSelector(check(0) + ":checked");
		await click(proposed + " > div:first-child input");
		await selected(2);
		assert.equal(await page.$(check(0) + ":checked"), null);
		await click(check(4));
		await selected(3);
		await contains(control("preview"), "对下游服务有什么影响");
		await capture("edited");
		counts(1, 0);
		await click(control("start"));
		await page.waitForSelector(dialog, { hidden: true });
		await page.waitForSelector('[data-testid="practice-thinking-field"]', { visible: true });
		await contains("[data-dock-scroll-area]", first);
		counts(1, 1);
		assert.equal(created[0]!.kind, "practice");
		assert.equal(created[0]!.workspace.mode, "learn");
		assert.equal(created[0]!.workspace.space, space.id);
		assert.deepEqual(created[0]!.retestBatch, { order: "list", items: [2, 4, 30].map(i => ({ course, id: items[i]!.id })) });
		assert.equal(sent[0]!.type, "text");
		assert.ok(sent[0]!.text.length < 160 && !sent[0]!.text.includes(first));
		const opening = JSON.stringify(fixture.requests[1]!.messages);
		assert.ok(opening.includes(first));
		assert.ok(![solution, attempt, verdict, goal].some(text => opening.includes(text)));
		await capture("first");

		// The sidebar works independently of a practice draft. Only the
		// intersection of the current filters is eligible for this request.
		const filtered = items.filter((_, i) => !(i % 2));
		const narrowed = { ...request, query: "中等 简答", expected: filtered.map(({ id, course }) => ({ id, course })) };
		await page.goto(base + "/chat/new");
		await click('[data-testid="dsh-retest"]');
		await click(control("ask"));
		await page.locator(dialog + " input[type=search]").fill(narrowed.query);
		await contains(dialog + ' [data-retest-status="pending"] span', "21");
		await click(check(2));
		await selected(1);
		await page.locator(control("goal")).fill(retry);
		await page.waitForSelector(control("suggest") + ":enabled");
		await capture("sidebar");
		counts(1, 1);
		await click(control("suggest"));
		await page.waitForSelector(control("suggest-error"), { visible: true });
		await page.waitForSelector(control("suggest") + ":enabled");
		counts(2, 1);
		assert.deepEqual(suggestions[1], { ...narrowed, goal: retry });
		verifyCandidates(fixture.requests[2]!, retry, filtered);
		await selected(1);
		await page.waitForSelector(check(2) + ":checked");
		assert.ok(!await page.$eval(dialog, el => el.textContent?.includes("不应显示的无效结果")));
		await capture("invalid");
		await click(control("goal"));
		await page.keyboard.down("Control");
		await page.keyboard.press("KeyA");
		await page.keyboard.up("Control");
		await page.keyboard.sendCharacter(unrelated);
		counts(2, 1);
		await click(control("suggest"));
		await contains(control("scope"), empty);
		await page.waitForSelector(control("suggest-error"), { hidden: true });
		await selected(1);
		await page.waitForSelector(check(2) + ":checked");
		counts(3, 1);
		assert.deepEqual(suggestions[2], { ...narrowed, goal: unrelated });
		verifyCandidates(fixture.requests[3]!, unrelated, filtered);
		await capture("no-match");
		await click(control("close"));
		await page.waitForSelector(dialog, { hidden: true });
		counts(3, 1);
		assert.deepEqual(JSON.parse(await readFile(source, "utf8")).messages, original);
		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
});
