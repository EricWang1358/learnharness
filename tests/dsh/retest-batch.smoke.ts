import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { readPack } from "../../integrations/dsh-go-learnh/lib/pack.js";
import { readPortableFile } from "../../integrations/dsh-go-learnh/editor/portable.js";
import { examXml, wordArchive } from "./learnh-word-fixture.ts";
import { openPhoneArchive } from "./mobile-archive-fixture.ts";
import type { RetestPage } from "../../src/core/dsh-workspace.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const provider = "local-retest";
const first = "用一句话区分「幻觉」与「知识截止」。";
const second = "怎样避免同一次工具请求被重复执行？";
const solution = "幻觉是生成缺乏依据的内容，知识截止是训练数据在时间上的边界。";
const previous = "不知道，两者是同一回事吗？";
const explanation = "即使是训练时就存在的事实，也可能被模型编造。";
const followup = "如果接入搜索，还会出现幻觉吗？";
const reply = "会。检索到正确材料后，模型仍可能误读或虚构引文。";
const misquoted = "怎样加快工具请求的速度？";
const closing = "同一请求的多次重试应携带同一个幂等键。";
const after = "幂等键应该在什么时候生成？";
const finalReply = "在首次发起业务请求前生成，并在重试时复用。";

function question(index: number) {
	const title = "### 第 " + (index + 5) + " 题 · ";
	const n = index + 1;
	switch (index % 4) {
		case 0: return { statement: title + "中等·简答题\n\n" + (index ? "任务 " + n + " 遇到限流时，为什么要退避重试？" : first),
			modelSolution: index ? "避免重试请求加剧拥塞。" : solution };
		case 1: return { statement: title + "简单·简答题\n\n一次调用耗时 " + n + " 秒，如何区分模型和工具的耗时？",
			modelSolution: "分别记录两个阶段的起止时间。" };
		case 2: return { statement: title + "中等·单选题\n\n" + (index === 30 ? second : "第 " + n + " 次重试时怎样防止重复扣款？") +
			"\n\nA. 使用幂等键\nB. 缩短请求超时", modelSolution: "A。重复请求应使用同一幂等键。" };
		default: return { statement: title + "简单·填空题\n\n一次请求用掉 " + n + " 个 token，预算 100 个，还剩 ___ 个。",
			modelSolution: String(100 - n) };
	}
}

// Fourteen records per local calendar day. The two questions in the final
// practice straddle the page boundary, and are checked in reverse order.
function evidence() {
	const messages: object[] = [];
	for (let i = 41; i >= 0; i--) {
		let time = new Date(2026, 11, 19 - Math.floor(i / 14), 12, 0, 41 - i).getTime();
		function pair(name: string, input: object) {
			const id = name + i;
			messages.push(
				{ role: "assistant", id: "pose-" + id, timestamp: ++time, api: "openai-completions", provider, model: "tutor",
					stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: input }],
					usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
				{ role: "toolResult", id: "result-" + id, timestamp: ++time, toolCallId: id, toolName: name, content: [], isError: false, details: {} },
			);
		}
		pair("problem", { ...question(i), mode: "recall", target: [] });
		const text = i ? "还不确定" : previous;
		messages.push({ role: "custom", id: "trying-" + i, timestamp: ++time, customType: "practice-thinking",
			content: "Your thinking:\n" + text, display: true, details: { problemCallId: "problem" + i, text } });
		pair("conclude", { outcome: i % 2 ? "surrendered" : "solvedWithHints", retest: true, rung: "R1",
			missClass: "careless", verdict: "请再独立完成一次。" });
	}
	return messages;
}

test("DSH retest selects across pages and grades one original at a time in a normal practice", {
	timeout: 150_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const prompts: string[] = [];
	const fixture = await tutorFixture(t, index => {
		const request = fixture.requests[index - 1]!;
		if (!request.tools?.some(tool => tool.function.name === "problem")) return "错题复测";
		prompts.push(JSON.stringify(request.messages));
		switch (prompts.length) {
			case 1: return { name: "problem", id: "first", input: { mode: "recall", ...question(0) } };
			case 2: return { name: "conclude", input: { outcome: "solved", verdict: "区分正确。", rung: null, missClass: null, retest: false } };
			case 3: return explanation;
			case 4: return reply;
			// A model may paraphrase or omit the choices. The host owns the original.
			case 5: return { name: "problem", id: "second", input: { mode: "recall", ...question(30), statement: misquoted } };
			case 6: return { name: "conclude", input: { outcome: "solvedWithHints", verdict: "借助提示答对了。", rung: "R1",
				missClass: "discrimination", retest: true } };
			case 7: return closing;
			case 8: return finalReply;
			default: return "出现了意外的额外请求。";
		}
	});
	const { base, headers, api, select, data, workspace } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "八股项目");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, revision, name: "本机课堂", api: "openai-completions",
		models: ["tutor"], baseURL: fixture.endpoint, key: "local-fixture" });
	const slot = { model: { provider, id: "tutor" } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	const { id: course } = await (await api("/api/chats", { title: "AI Agent 应用开发自测：大模型基础与上下文窗口",
		kind: "practice", workspace: { space: space.id, mode: "learn" } })).json();
	const source = resolve(data, "chats", course + ".json");
	const record = JSON.parse(await readFile(source, "utf8"));
	const original = evidence();
	await writeFile(source, JSON.stringify({ ...record, messages: original }));
	await workspace({ action: "switch", space: space.id });
	const list = (status: "pending" | "passed") => workspace<RetestPage>({ action: "retest-list", space: space.id, status, limit: 100 });
	const { items } = await list("pending");
	const { selectable } = await workspace<RetestPage>({ action: "retest-list", space: space.id, limit: 30 });
	assert.equal(items.length, 42);
	assert.deepEqual(selectable, items.map(({ course, id }) => ({ course, id })));
	assert.ok(items[0]!.preview.includes(first) && items[30]!.preview.includes(second));

	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1500, height: 960 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(20_000);
		const created: { kind: string; workspace: { mode: string; space: string }; retestBatch: unknown }[] = [];
		const sent: { type: string; text?: string }[] = [];
		const errors: string[] = [];
		page.on("pageerror", err => errors.push(String(err).slice(0, 240)));
		await page.setRequestInterception(true);
		page.on("request", request => {
			const url = new URL(request.url());
			if (url.origin !== base) return void request.abort();
			if (request.method() === "POST") {
				if (url.pathname === "/api/chats") created.push(JSON.parse(request.postData()!));
				if (url.pathname === "/api/chat") sent.push(JSON.parse(request.postData()!).input);
			}
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const capture = async (name: string) => {
			const out = process.env.LH_DSH_SCREENSHOTS;
			if (!out) return;
			await mkdir(out, { recursive: true });
			await page.evaluate(async () => { await document.fonts.ready; });
			await page.screenshot({ path: resolve(out, "batch-" + name + ".png") as `${string}.png` });
		};
		const dialog = '[data-testid="dsh-retest-dialog"]';
		const control = (name: string) => dialog + ' [data-testid="retest-' + name + '"]';
		const check = (i: number) => dialog + ' [data-retest-select="' + items[i]!.id + '"]';
		const row = (i: number) => dialog + ' [data-retest-id="' + items[i]!.id + '"]';
		const click = (selector: string) => page.locator(selector).click();
		const contains = (selector: string, text: string) => page.waitForFunction((s, v) =>
			document.querySelector(s)?.textContent?.includes(v), {}, selector, text);
		const count = (selector: string, value: number) => page.waitForFunction((s, n) =>
			document.querySelector(s)?.textContent?.match(/\d+/)?.[0] === String(n), {}, selector, value);
		const pending = (n: number) => count(dialog + ' [data-retest-status="pending"] span', n);
		const selected = (n: number) => count(control("selected"), n);
		const order = () => page.$eval(control("order"), el => (el as HTMLButtonElement).value);
		const setDate = (name: string, date: string) => page.$eval(control(name), (field, value) => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
			field.dispatchEvent(new Event("input", { bubbles: true }));
			field.dispatchEvent(new Event("change", { bubbles: true }));
		}, date);
		await page.goto(base + "/chat/new");
		const downloads = resolve(fixture.home, "mobile");
		await mkdir(downloads);
		const cdp = await page.createCDPSession();
		await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
		const downloaded = async (name: string) => {
			const path = resolve(downloads, name);
			for (let n = 0; n < 55; n++) {
				const bytes = await readFile(path).catch(() => null);
				if (bytes?.length) return bytes;
				await delay(100);
			}
			throw new Error("Download did not arrive: " + name);
		};
		const mobile = '[data-testid="retest-mobile-dialog"]';
		const mobileInput = (id: string) => mobile + ' [data-testid="mobile-' + id + '"]';
		// Course export works without going through the retest list. Selecting
		// a search result must keep any earlier picks and save in course order.
		const session = '[data-session-id="' + course + '"]';
		await page.waitForSelector(session, { visible: true });
		await page.click(session, { button: "right" });
		await contains("[data-testid=ctx-to-phone]", "Beta");
		await click("[data-testid=ctx-to-phone]");
		await page.waitForSelector(mobileInput("question"));
		await contains(mobile + " h2", "Beta 测试版 · 可选");
		assert.equal(await page.$$eval(mobileInput("question"), all => all.length), 42);
		await click(mobileInput("select"));
		await contains(mobileInput("course"), "已选 42 题");
		await click(mobileInput("clear"));
		await page.locator(mobileInput("search")).fill("知识截止");
		await click(mobileInput("question"));
		await page.locator(mobileInput("search")).fill("中等 单选");
		await click(mobileInput("select"));
		await contains(mobileInput("course"), "已选 11 题");
		await click(mobileInput("chosen"));
		await contains(mobileInput("course"), "知识截止");
		assert.equal(await page.$$eval(mobileInput("question"), all => all.length), 11);
		await click(mobileInput("chosen"));
		assert.equal(await page.$eval(mobileInput("search"), el => (el as HTMLInputElement).value), "中等 单选");
		await page.locator(mobileInput("title")).fill("随堂复习");
		await click(mobileInput("reference"));
		await contains(mobileInput("summary"), "不附答案");
		await capture("course-export");
		await page.setViewport({ width: 640, height: 600 });
		assert.ok(await page.$eval(mobile, el => el.scrollWidth === el.clientWidth &&
			el.getBoundingClientRect().bottom <= window.innerHeight));
		await capture("course-export-narrow");
		await click(mobileInput("save"));
		const study = readPack(await downloaded("LearnH-随堂复习.json"), "随堂复习.json");
		assert.equal(study.questions.length, 11);
		assert.ok(study.questions[0]!.prompt.includes("第 39 次重试"));
		assert.ok(study.questions.at(-1)!.prompt.includes(first));
		assert.ok(study.questions.every(q => !q.solution && !q.key));
		assert.ok(!JSON.stringify(study).includes(previous));
		assert.equal(created.length, 0);
		assert.equal(sent.length, 0);
		await click(mobileInput("back"));
		await page.waitForSelector(mobile, { hidden: true });
		await page.setViewport({ width: 1500, height: 960 });
		await click('[data-testid="dsh-retest"]');
		await pending(42);
		await contains(control("preview"), first);
		const preview = await page.$eval(dialog, el => (el as HTMLElement).innerText);
		assert.ok(!preview.includes(solution) && !preview.includes(previous));
		assert.equal(await page.$(control("answer")), null);
		assert.equal(await order(), "list");
		await capture("preview");

		const search = dialog + " input[type=search]";
		await page.locator(search).fill("中等 简答");
		await pending(11);
		await click(control("dates"));
		await page.waitForSelector(control("from"), { visible: true });
		await setDate("from", "2026-12-18");
		await pending(7);
		await setDate("to", "2026-12-18");
		await pending(3);
		assert.deepEqual(await page.$$eval(dialog + " [data-retest-id]", els => els.map(el => el.getAttribute("data-retest-id"))),
			[16, 20, 24].map(i => items[i]!.id));
		await click(control("all"));
		await selected(3);
		await capture("filters");
		await setDate("to", "");
		await setDate("from", "");
		await pending(11);
		await selected(0);
		await page.focus(search);
		await page.keyboard.down("Control");
		await page.keyboard.press("KeyA");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await pending(42);
		await click(control("all"));
		await selected(42);
		await capture("all");
		// Export the full, cross-page selection and an explicitly picked
		// reading. The file must round-trip through the phone decoder without
		// first launching a chat or mutating any study records.
		const note = resolve(folder, "复习提纲.md");
		await writeFile(note, "章节一\n\n工具调用的重试策略");
		await contains(control("mobile"), "Beta");
		await contains(control("phone-return"), "Beta");
		await click(control("mobile"));
		await page.waitForSelector(mobile, { visible: true });
		await contains(mobile, "练习进度不会自动同步");
		await page.locator(mobileInput("title")).fill("Agent 复习");
		await (await page.$(mobile + ' input[type="file"]'))!.toElement("input").then(input => input.uploadFile(note));
		await contains(mobile, "复习提纲");
		await capture("mobile");
		await click(mobileInput("save"));
		await contains(mobileInput("saved"), "LearnH-Agent-复习.json");
		const target = resolve(downloads, "LearnH-Agent-复习.json");
		const bytes = await downloaded("LearnH-Agent-复习.json");
		const pack = readPack(bytes, target);
		assert.equal(pack.questions.length, 42);
		assert.equal(pack.questions[0]!.prompt, question(0).statement);
		assert.equal(pack.questions[30]!.prompt, question(30).statement.split("\n\nA.")[0]);
		assert.deepEqual(pack.questions[30]!.choices, ["A. 使用幂等键", "B. 缩短请求超时"]);
		assert.equal(pack.questions[0]!.solution, solution);
		assert.deepEqual(pack.materials, [{ title: "复习提纲", text: "章节一\n\n工具调用的重试策略" }]);
		assert.equal(await page.$eval(mobileInput("format-json"), el => (el as HTMLInputElement).checked), true);
		await click(mobileInput("format-html"));
		await contains(mobileInput("save"), "保存离线网页");
		await capture("mobile-html");
		await click(mobileInput("save"));
		const htmlName = "LearnH-Agent-复习.html";
		await contains(mobileInput("saved"), htmlName);
		const html = await downloaded(htmlName);
		assert.ok(html.includes("Content-Security-Policy"));
		assert.deepEqual(await readPortableFile(new File([new Uint8Array(html)], htmlName)), pack);
		await click(mobileInput("format-zip"));
		await contains(mobileInput("save"), "保存 ZIP");
		await page.setViewport({ width: 414, height: 680 });
		await capture("phone-zip");
		assert.ok(await page.$eval(mobile + " header", el => el.scrollWidth <= el.clientWidth));
		assert.equal(await page.$eval(mobile + " fieldset.ds-mobile-format", el => el.scrollWidth <= el.clientWidth), true);
		await click(mobileInput("save"));
		const archiveName = "LearnH-Agent-复习.zip";
		await contains(mobileInput("saved"), archiveName);
		const archive = openPhoneArchive(await downloaded(archiveName));
		assert.deepEqual(archive.get("LearnH.json"), bytes);
		assert.deepEqual(archive.get("LearnH.html"), html);
		assert.ok(archive.get("01-Start.txt")!.includes("从本地导入"));
		assert.ok(!archive.get("01-Start.txt")!.includes(course));
		await page.setViewport({ width: 1500, height: 960 });
		for (const secret of [course, space.id, previous, "还不确定", "请再独立完成一次。", folder]) {
			assert.ok(!bytes.includes(secret), "No prior work or host identifiers in exports");
			assert.ok(!html.includes(secret), "Offline practice keeps the same privacy boundaries");
		}
		assert.equal(created.length, 0);
		assert.equal(sent.length, 0);
		assert.deepEqual(await list("pending").then(r => r.items), items);
		await page.keyboard.press("Escape");
		await page.waitForSelector(mobile, { hidden: true });
		await selected(42);
		// An empty status tab has no question preview or launch footer.
		// The phone kit and a readings-only export should still work here.
		await click(dialog + ' [data-retest-status="skipped"]');
		await click(dialog + ' .ds-retest-empty [data-testid="retest-mobile"]');
		await page.waitForSelector(mobileInput("save") + ":disabled");
		assert.equal(await page.$(mobileInput("reference")), null);
		await capture("phone-help");
		await page.setViewport({ width: 640, height: 600 });
		await page.focus(mobileInput("help"));
		await page.keyboard.press("Enter");
		// Chromium keeps layout boxes for the collapsed contents of <details>.
		// Check the actual disclosure state and effective visibility.
		await page.waitForSelector(mobile + " details:not([open])");
		assert.equal(await page.$eval(mobileInput("plugin"), el => el.checkVisibility()), false);
		await page.keyboard.press("Enter");
		await page.waitForSelector(mobile + " details[open]");
		assert.equal(await page.$eval(mobileInput("plugin"), el => el.checkVisibility()), true);
		await page.focus(mobileInput("editor"));
		assert.ok(await page.$eval(mobile, el => {
			const body = el.querySelector(".ds-mobile-content")!;
			const button = el.querySelector("footer .primary")!.getBoundingClientRect();
			return body.scrollWidth <= body.clientWidth && el.getBoundingClientRect().top >= 0 &&
				button.right < innerWidth && button.bottom < innerHeight;
		}));
		await capture("phone-help-narrow");
		for (const tool of ["plugin", "editor"]) {
			await click(mobileInput(tool));
			await contains(mobileInput("tool-saved"), tool === "plugin" ? ".tgz" : ".html");
			const name = await page.$eval(mobileInput("tool-saved"), el => el.textContent!.split(" · ").at(-1)!);
			assert.match(name, tool === "plugin" ? /^dsh-go-learnh-\d+\.\d+\.\d+\.tgz$/ : /^LearnH-editor\.html$/);
			const data = await downloaded(name);
			if (tool === "plugin") {
				assert.ok(gunzipSync(data).includes("package/cordis.patch.yml"));
				assert.deepEqual(archive.get(name), data);
			}
			else assert.ok(data.includes("Content-Security-Policy") && data.includes("connect-src 'none'"));
			assert.ok(!data.includes(course) && !data.includes(folder));
		}
		await page.locator(mobileInput("title")).fill("资料包");
		await (await page.$(mobile + ' input[type="file"]'))!.toElement("input").then(input => input.uploadFile(note));
		await click(mobileInput("save") + ":enabled");
		const reading = readPack(await downloaded("LearnH-资料包.json"), "资料包.json");
		assert.deepEqual(reading.questions, []);
		assert.deepEqual(reading.materials, pack.materials);
		const lecture = resolve(folder, "课堂摘要.docx");
		await writeFile(lecture, wordArchive(examXml("<w:t>阅读题 &amp; 练习</w:t>")));
		await (await page.$(mobileInput("attachments")))!.toElement("input").then(input => input.uploadFile(lecture));
		await contains(mobile, "课堂摘要");
		await click(mobileInput("format-html"));
		await click(mobileInput("save") + ":enabled");
		const lectureName = "LearnH-资料包.html";
		const web = new File([new Uint8Array(await downloaded(lectureName))], lectureName);
		const lessons = await readPortableFile(web);
		assert.deepEqual(lessons.questions, []);
		assert.deepEqual(lessons.materials, [...pack.materials, { title: "课堂摘要", text: "阅读题 & 练习" }]);
		assert.equal(created.length, 0);
		assert.equal(sent.length, 0);
		await click(mobileInput("back"));
		await page.setViewport({ width: 1500, height: 960 });
		await click(dialog + ' [data-retest-status="pending"]');
		await contains(control("preview"), first);
		await click(control("all"));
		await selected(42);
		await cdp.detach();
		// Bring back a review list. Neither the pasted text nor the portable
		// reading belongs in a network request. A dry run must not change the
		// current selection, let alone write a passing mark or open a chat.
		const digest = createHash("sha256").update(JSON.stringify(pack)).digest("hex");
		const marker = "LearnH-1 " + digest + " H" + "P".repeat(29) + "R" + "N".repeat(11);
		const phone = (id: string) => '[data-testid="mobile-' + id + '"]';
		const pasteMarker = async (value: string) => {
			// Long locator.fill() calls set the DOM value directly, bypassing
			// React. Insert the full string as one input event without a clipboard.
			await page.focus(phone("marker"));
			await page.$eval(phone("marker"), el => (el as HTMLTextAreaElement).select());
			await page.keyboard.sendCharacter(value);
		};
		const outgoing: string[] = [];
		const track = (r: import("puppeteer-core").HTTPRequest) => { if (r.postData()) outgoing.push(r.postData()!); };
		page.on("request", track);
		for (const apply of [false, true]) {
			await click(control("phone-return"));
			await page.waitForSelector(phone("return-dialog"), { visible: true });
			await contains(phone("return-dialog") + " h2", "Beta 测试版 · 可选");
			await contains(phone("return-dialog"), "不会改写复测记录");
			const original = apply ? resolve(downloads, htmlName) : target;
			await (await page.$(phone("original")))!.toElement("input").then(input => input.uploadFile(original));
			if (!apply) {
				await pasteMarker(marker.replace(digest, "0".repeat(64)));
				await click(phone("match"));
				await contains(phone("return-dialog") + " [role=alert]", "顺序不一致");
				assert.equal(await page.$(phone("pick")), null);
			}
			if (apply) {
				const list = resolve(downloads, "LearnH-review.txt");
				const input = await (await page.$(phone("list-file")))!.toElement("input");
				await pasteMarker(marker);
				await writeFile(list, marker + "\n" + marker);
				await input.uploadFile(list);
				await contains(phone("return-dialog") + " [role=alert]", "完整清单");
				assert.equal(await page.$(phone("match") + ":enabled"), null);
				await writeFile(list, "我的复习清单\n" + marker);
				await input.uploadFile(list);
				await page.waitForSelector(phone("match") + ":enabled");
				assert.equal(await page.$eval(phone("marker"), el => (el as HTMLTextAreaElement).value), marker.split(/\r?\n/).at(-1));
			} else await pasteMarker("我的复习清单\n" + marker);
			if (!apply) await capture("phone-form");
			await click(phone("match"));
			await contains(phone("pick"), "2 题");
			await contains(phone("preview"), first);
			await contains(phone("preview"), second);
			assert.equal(await page.$$eval(phone("preview") + " li", list => list.length), 2);
			if (!apply) {
				await capture("phone-preview");
				await click(phone("unanswered"));
				await contains(phone("pick"), "13 题");
				await page.setViewport({ width: 640, height: 600 });
				await capture("phone-narrow");
				await click(phone("cancel"));
				await page.setViewport({ width: 1500, height: 960 });
			} else {
				await click(phone("pick"));
			}
			await page.waitForSelector(phone("return-dialog"), { hidden: true });
			await selected(apply ? 2 : 42);
		}
		page.off("request", track);
		assert.ok(!outgoing.some(body => body.includes(digest) || body.includes("工具调用的重试策略") || body.includes("我的复习清单")));
		assert.equal(created.length, 0);
		assert.equal(sent.length, 0);
		assert.deepEqual(await list("pending").then(r => r.items), items);
		await click(control("clear"));
		await click(control("all"));
		await selected(42);
		await click(control("order"));
		await click('[data-testid="retest-order-ai"]');
		await click(dialog + " .ds-retest-pages button:last-child");
		await page.waitForSelector(check(30) + ":checked");
		assert.equal(await order(), "ai", "Pagination must preserve the learner's choice of order");
		await click(control("order"));
		await click('[data-testid="retest-order-list"]');
		assert.equal(await page.$$eval(dialog + " [data-retest-select]:checked", els => els.length), 12);
		await click(check(30));
		await selected(41);
		await click(control("clear"));
		await page.waitForSelector(control("start") + ":disabled");
		await click(row(30));
		await contains(control("preview"), second);
		await click(check(30));
		await selected(1);
		await click(dialog + " .ds-retest-pages button:first-child");
		await click(check(0));
		await selected(2);
		await contains(control("preview"), first);
		await capture("selected");
		await click(control("start"));

		const answer = '[data-testid="practice-thinking-field"] [contenteditable="true"]';
		const editor = '[data-testid="composer"] [contenteditable="true"]';
		const next = '[data-testid="next-problem-button"]';
		const idle = '[data-testid="composer"] button[type="submit"]:disabled';
		await page.waitForFunction(() => /^\/chat\/(?!new$)[\w-]+$/.test(location.pathname));
		assert.notEqual(new URL(page.url()).pathname, "/chat/" + course);
		await page.waitForSelector(dialog, { hidden: true });
		await page.waitForSelector(answer, { visible: true });
		await contains("[data-dock-scroll-area]", first);
		assert.equal(created.length, 1);
		assert.equal(created[0]!.kind, "practice");
		assert.equal(created[0]!.workspace.mode, "learn");
		assert.equal(created[0]!.workspace.space, space.id);
		assert.ok(!Object.hasOwn(created[0]!, "openingText"));
		assert.deepEqual(created[0]!.retestBatch, { order: "list", items: [0, 30].map(i => ({ course, id: items[i]!.id })) });
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.type, "text");
		assert.ok(sent[0]!.text?.trim() && sent[0]!.text.length < 160);
		assert.ok(!JSON.stringify([sent, created]).includes(solution) && !JSON.stringify(sent).includes(previous));
		assert.ok(prompts[0]!.includes(first));
		assert.ok(![previous, solution, second].some(text => prompts[0]!.includes(text)), "Only the first original should reach the tutor");
		assert.ok(!await page.evaluate((a, b) => document.body.innerText.includes(a) || document.body.innerText.includes(b), solution, second));
		await capture("first");

		await click(answer);
		await page.keyboard.sendCharacter("前者指模型编造内容，后者指训练数据的时间范围。");
		await page.keyboard.press("Enter");
		await contains('[data-testid="conclude-card"]', "区分正确");
		await contains("body", explanation);
		await page.waitForSelector(next, { visible: true });
		await capture("graded");
		await click(editor);
		await page.keyboard.sendCharacter(followup);
		await page.keyboard.press("Enter");
		await contains("body", reply);
		await page.waitForSelector(next, { visible: true });
		assert.ok(prompts[3]!.includes(followup));
		assert.equal(await page.$(answer), null, "Asking for more detail must not advance the batch");
		assert.deepEqual(sent.map(input => input.type), ["text", "thinking", "text"]);
		await capture("followup");
		await page.reload();
		await page.waitForSelector(next, { visible: true });
		await contains("body", reply);
		assert.equal(prompts.length, 4, "loading the saved practice should not reissue a turn");
		assert.equal(await page.$('[data-testid="cool-ui-prompt"]'), null, "announcements must not cover a restored lesson");
		assert.ok(await page.$eval(next, button => {
			const { left, top, width, height } = button.getBoundingClientRect();
			return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
		}), "Next must receive the click at its center");
		await click(next);
		await page.waitForSelector(answer, { visible: true });
		await contains("[data-dock-scroll-area]", second);
		assert.ok(!await page.evaluate(value => document.body.innerText.includes(value), misquoted));
		assert.deepEqual(await page.$$eval("[data-practice-option]", els => els.map(el => el.getAttribute("data-practice-option"))), ["A", "B"]);
		assert.equal(sent.at(-1)!.type, "next");
		assert.ok(prompts[4]!.includes(second));
		await capture("second");
		await page.reload();
		await page.waitForSelector(answer, { visible: true });
		await contains("[data-dock-scroll-area]", second);
		await contains("[data-dock-scroll-area]", "2 / 2");
		assert.equal(prompts.length, 5);
		await click('[data-practice-option="A"]');
		await page.keyboard.sendCharacter("，我是看了提示才想起来的。");
		await page.keyboard.press("Enter");
		await contains("body", "借助提示答对了");
		await contains("body", closing);
		// The Next button is also temporarily absent during streaming.
		// Wait for the empty, idle send button before entering a follow-up.
		await page.waitForSelector(idle, { visible: true });
		assert.equal(await page.$(next), null);
		await capture("finished");
		await page.reload();
		await contains("body", closing);
		await page.waitForSelector(editor, { visible: true });
		assert.equal(await page.$(next), null, "a completed review must not flash a Next button during reload");
		await page.waitForSelector(idle, { visible: true });
		assert.equal(prompts.length, 7);
		await click(editor);
		await page.keyboard.sendCharacter(after);
		await page.keyboard.press("Enter");
		await contains("body", finalReply);
		await page.waitForSelector(idle, { visible: true });
		assert.ok(prompts[7]!.includes(after));
		assert.equal(sent.at(-1)!.type, "text");
		assert.equal(await page.$(next), null);
		assert.equal(await page.$(answer), null);
		await capture("finished-followup");

		const passed = await list("passed");
		assert.deepEqual(passed.counts, { pending: 41, passed: 1, skipped: 0 });
		assert.deepEqual(passed.items.map(item => [item.course, item.id, item.last?.outcome]), [[course, items[0]!.id, "independent"]]);
		const remaining = await list("pending");
		assert.equal(remaining.items.find(item => item.id === items[30]!.id)?.last?.outcome, "assisted");
		assert.ok(remaining.items.every(item => item.course === course), "The batch must not create duplicate mistakes");
		// Exercise the creation route with every reference, not just a single
		// page. The public workspace view should expose only the item count.
		const { id: full } = await (await api("/api/chats", { title: "全部错题", kind: "practice", workspace: { space: space.id, mode: "learn" },
			retestBatch: { order: "list", items: selectable } })).json();
		const fullCourse = (await workspace()).courses[full]!;
		assert.equal(fullCourse.retestTotal, 42);
		assert.ok(!Object.hasOwn(fullCourse, "retestBatch"));
		assert.deepEqual(JSON.parse(await readFile(source, "utf8")).messages, original);
		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
});
