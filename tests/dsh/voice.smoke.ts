/**
 * Windows x64, built Main desktop resources, Chrome, installed System.Speech
 * voice and a pinned SenseVoice model directory. No user audio or real account.
 * Set LH_DSH_SMOKE_SERVER, LH_DSH_SMOKE_ELECTRON and LH_DSH_VOICE_MODEL.
 * LH_DSH_LONG_VOICE=1 also checks a 45 s stop on the real capture graph.
 * Run node --import tsx --test tests/dsh/voice.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { synthesizeWindowsSpeech } from "./speech-fixture.ts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { tutorFixture } from "./upstream.ts";
import { desktopFixture } from "./desktop-fixture.ts";


test("packaged Windows DSH · offline voice settings, editable main and side drafts, cancel and removal", {
	timeout: 180_000,
	skip: process.platform !== "win32" || !process.env.LH_DSH_VOICE_MODEL ? "Requires Windows with LH_DSH_VOICE_MODEL set" : false,
}, async t => {
	const root = resolve(process.env.LH_DSH_SMOKE_SERVER ?? ".next");
	const source = resolve(process.env.LH_DSH_VOICE_MODEL!);
	const { home, env, endpoint, trackChild, requests } = await tutorFixture(t, () => "Voice classroom is ready.");
	const data = resolve(home, "data");
	await mkdir(resolve(data, "dsh/home"), { recursive: true });
	await writeFile(resolve(data, "dsh/home/cordis.patch.yml"), "- id: session-title-llm\n  disabled: true\n");
	const audio = resolve(home, "synthetic.wav");
	synthesizeWindowsSpeech(audio);
	const wav = await readFile(audio);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.ok(wav.length > 32000);

	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	assert.ok(address && typeof address === "object");
	socket.close();
	await once(socket, "close");
	const base = "http://127.0.0.1:" + address.port;
	const capability = randomBytes(32).toString("hex");
	const headers = { "x-learnharness-desktop": capability };
	const server = spawn(process.env.LH_DSH_SMOKE_ELECTRON ?? process.execPath, ["server.js"], {
		cwd: resolve(root, "standalone"), windowsHide: true, stdio: "ignore",
		env: {
			...env, NODE_ENV: "production", PORT: String(address.port), HOSTNAME: "127.0.0.1",
			APPDATA: home, LOCALAPPDATA: home, NEXT_TELEMETRY_DISABLED: "1", ELECTRON_RUN_AS_NODE: "1",
			LH_AUTH_FILE: resolve(home, "auth.json"), LH_DATA_DIR: data, LH_DSH_DESKTOP_PROVIDERS: "1",
			LH_DSH_RUNTIME_DIR: resolve(root, "dsh"), LH_DSH_NODE: resolve(root, "dsh/node.exe"),
			LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: capability,
		},
	});
	trackChild(server);
	for (let i = 0; i < 250; i++) {
		assert.equal(server.exitCode, null);
		if (await fetch(base + "/api/settings", { headers, signal: t.signal }).then(r => r.ok, () => false)) break;
		await wait(100);
	}
	const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
		const res = await fetch(base + path, {
			method, headers: { ...headers, "Content-Type": "application/json", "X-LH-Provider-Edit": "1" },
			body: JSON.stringify(body), signal: t.signal,
		});
		assert.ok(res.ok, method + " " + path + " returned " + res.status);
		return res;
	};
	const statusPath = "/api/stt/local?engine=sensevoice";
	const modelPath = "/api/stt/local/model?engine=sensevoice";
	assert.ok(!(await fetch(base + statusPath)).ok);
	assert.equal((await (await api("/api/settings")).json()).dictationEngine, "sensevoice");
	assert.equal((await (await api(statusPath)).json()).model.state, "missing");

	const initial = await (await api("/api/dsh-providers")).json();
	const provider = "lh-voice";
	await api("/api/dsh-providers", { action: "add", provider, name: "Voice test", baseURL: endpoint, api: "openai-completions", models: ["tutor"], vision: true, revision: initial.revision, key: "local-fixture" });
	const slot = { model: { provider, id: "tutor" } };
	await api("/api/settings/models", { strong: slot, cheap: slot, vision: slot }, "PUT");
	const { id } = await (await api("/api/chats", { title: "Voice test" })).json();
	await api("/api/chat", { chatId: id, input: { type: "text", text: "Open a test classroom" } });
	assert.match(await (await api("/api/chats/" + id + "/stream")).text(), /\[DONE\]/);
	assert.equal(requests.length, 1);

	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({
		headless: true, defaultViewport: { width: 1440, height: 980 },
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
		args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + audio],
	});
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(20_000);
		const uploads: string[] = [];
		await page.setRequestInterception(true);
		page.on("request", request => {
			const url = new URL(request.url());
			if (url.pathname.startsWith("/api/stt/transcribe/") || url.pathname === "/api/stt/token") uploads.push(url.pathname);
			if (url.origin !== base) return void request.abort();
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const editor = '[data-testid="composer"] [contenteditable="true"]';
		const mic = '[data-testid="dictation-toggle"]';
		const bar = '[data-testid="dictation-bar"]';
		const config = '[data-testid="voice-model-sensevoice"]';
		await page.goto(base + "/chat/" + id);
		await page.waitForFunction(() => document.body.innerText.includes("Voice classroom is ready."));
		await page.waitForSelector(editor, { visible: true });
		await page.waitForNetworkIdle({ idleTime: 600, concurrency: 3 });
		const picker = '[data-testid="dsh-voice-picker"]';
		assert.equal(await page.$(picker), null, "no unconfigured services");
		const setup = '[data-testid="dsh-voice-setup"]';
		await page.waitForSelector(setup, { visible: true });
		assert.equal(await page.$eval(setup, b => b.getAttribute("aria-label")), "配置语音输入");
		// Starting with no weights must take the user directly to local
		// setup. Installing the model must leave the microphone off.
		await page.locator(mic).click();
		await page.waitForSelector(config, { visible: true });
		assert.deepEqual(uploads, []);
		assert.equal(requests.length, 1);
		assert.equal(await page.$(bar), null);
		await page.waitForFunction(s => document.querySelector(s)?.textContent?.includes("从已有目录导入"), {}, config);
		await page.$eval(config, panel => Array.from(panel.querySelectorAll("button")).find(b => b.textContent === "从已有目录导入")!.click());
		await page.locator(config + " input").fill(source);
		await page.$eval(config, panel => Array.from(panel.querySelectorAll("button")).find(b => b.textContent === "校验并复制到学习版")!.click());
		await page.waitForSelector(config + " .dsh-dot", { visible: true });
		await page.$eval(config, panel => Array.from(panel.querySelectorAll("button")).find(b => b.textContent === "校验文件")!.click());
		await page.waitForFunction(s => document.querySelector(s)?.textContent?.includes("校验通过"), {}, config);
		assert.equal((await (await api(statusPath)).json()).model.state, "ready");
		await page.waitForSelector(picker);
		assert.equal(await page.$(setup), null);
		await page.locator('[data-testid="voice-settings"] ' + picker).click();
		const menu = '[data-testid="dsh-voice-picker-menu"]';
		await page.waitForSelector(menu, { visible: true });
		assert.deepEqual(await page.$$eval(menu + ' [role="menuitemradio"]', buttons => buttons.map(b => b.getAttribute("value"))), ["sensevoice"]);
		await page.keyboard.press("Escape");
		await page.waitForSelector(menu, { hidden: true });
		const preview = '[data-testid="voice-trial-toggle"]';
		await page.locator(preview).click();
		await page.waitForSelector(preview + '[aria-pressed="true"]');
		const timer = '[data-testid="voice-clock"]';
		assert.ok(await page.$eval(timer, el => el.matches(":disabled") && el.textContent?.includes("已录时长")));
		await wait(5400);
		assert.match(await page.$eval(preview + ' [data-testid="dictation-clock"]', el => el.textContent ?? ""), /^[1-9]\d*s$/);
		await page.locator(preview).click();
		await page.waitForSelector('[data-testid="voice-trial-text"]');
		assert.match(await page.$eval('[data-testid="voice-trial-text"]', el => el.textContent ?? ""), /学习|数学|语音|测试|mathematics|microphone|learning|test/i);
		assert.equal(await page.$eval(editor, el => el.textContent),"");
		assert.deepEqual(uploads.splice(0), ["/api/stt/transcribe/sensevoice"]);
		assert.equal(requests.length, 1);
		if (process.env.LH_DSH_VOICE_SCREENSHOT) await page.screenshot({ path: process.env.LH_DSH_VOICE_SCREENSHOT as `${string}.png` });
		await page.locator(timer).click();
		const [saved] = await Promise.all([
			page.waitForResponse(r => r.url() === base + "/api/settings/dictation" && r.request().method() === "PUT"),
			page.locator('[data-testid="voice-clock-menu"] button[value="remaining"]').click(),
		]);
		assert.ok(saved.ok());
		await page.locator('[data-testid="settings-close"]').click();
		await page.waitForSelector(config, { hidden: true });

		const finish = async (selector: string, minimumSeconds?: number) => {
			const [reply] = await Promise.all([
				page.waitForResponse(r => r.url() === base + "/api/stt/transcribe/sensevoice"),
				page.locator(selector).click(),
			]);
			assert.equal(reply.status(), 200);
			if (minimumSeconds) {
				// The endpoint receives 16 kHz mono PCM16, without a file header.
				// Check the recording length, not just a match in its first words.
				const bytes = Number(reply.request().headers()["content-length"]);
				assert.ok(bytes >= minimumSeconds * 16000 * 2, `Only ${bytes} bytes of long dictation reached the transcriber`);
			}
			const { text } = await reply.json();
			assert.match(text, /学习|数学|语音|测试|mathematics|microphone|learning|test/i);
			return text;
		};
		await page.click(editor);
		await page.keyboard.type("Draft ");
		await page.locator(mic).click();
		await page.waitForFunction(s => document.querySelector(s)?.textContent?.includes("停止"), {}, bar);
		const sustained = process.env.LH_DSH_LONG_VOICE === "1";
		await wait(sustained ? 45500 : 5500);
		assert.match(await page.$eval(bar + ' [data-testid="dictation-clock"]', el => el.textContent ?? ""), /^剩 \d+s$/);
		const transcript = await finish(bar + " " + mic, sustained ? 43 : undefined);
		await page.waitForFunction((s, text) => document.querySelector(s)?.textContent?.includes(text), {}, editor, transcript);
		const draft = await page.$eval(editor, el => el.textContent);
		assert.match(draft ?? "", /^Draft/);
		assert.equal(requests.length, 1);

		await page.locator(mic).click();
		await page.waitForFunction(s => document.querySelector(s)?.textContent?.includes("停止"), {}, bar);
		for (const width of [1440, 650, 520]) {
			await page.setViewport({ width, height: 780 });
			await wait(200);
			const visible = await page.$eval(bar, el => {
				const buttons = Array.from(el.querySelectorAll("button"));
				return buttons.length === 2 && buttons.every(button => {
					const rect = button.getBoundingClientRect();
					return rect.width >= 24 && rect.height >= 28 && button.scrollWidth <= button.clientWidth + 1 &&
						button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
				}) && buttons[0]!.getBoundingClientRect().right <= buttons[1]!.getBoundingClientRect().left;
			});
			assert.ok(visible, "Recording time and cancel must be independently clickable at " + width);
		}
		await page.$eval(bar, el => Array.from(el.querySelectorAll("button")).find(b => b.textContent === "取消")!.click());
		await page.waitForSelector(bar, { hidden: true });
		await page.setViewport({ width: 1440, height: 980 });
		assert.equal(await page.$eval(editor, el => el.textContent), draft);
		assert.deepEqual(uploads, ["/api/stt/transcribe/sensevoice"]);

		const side = '[data-testid="side-dictation-toggle"]';
		const input = '[data-testid="side-thread-input"]';
		await page.locator('[data-testid="side-conversation-button"]').click();
		await page.waitForSelector(input, { visible: true });
		assert.equal(await page.$eval(input, el => el.getAttribute("placeholder")), "在这里提问…");
		await page.type(input, "Side draft");
		const sideClock = '[data-testid="side-dictation-status"] [data-testid="dictation-clock"]';
		await page.locator(side).click();
		await page.waitForSelector(sideClock, { visible: true });
		assert.match(await page.$eval(sideClock, el => el.textContent ?? ""), /^剩 \d+s$/);
		assert.equal(await page.$(bar + ' [data-testid="dictation-clock"]'), null);
		await page.locator('[data-testid="side-dictation-cancel"]').click();
		await page.waitForSelector(sideClock, { hidden: true });
		assert.equal(await page.$eval(input, el => (el as HTMLTextAreaElement).value), "Side draft");
		assert.equal(await page.$eval(editor, el => el.textContent), draft);
		assert.deepEqual(uploads, ["/api/stt/transcribe/sensevoice"], "cancelling a side recording keeps audio in the renderer");
		await page.locator(side).click();
		await page.waitForSelector(side + '[aria-pressed="true"]', { visible: true });
		await wait(5500);
		const sideText = await finish(side);
		await page.waitForFunction((s, text) => (document.querySelector(s) as HTMLTextAreaElement)?.value.includes(text), {}, input, sideText);
		assert.equal(await page.$eval(input, el => (el as HTMLTextAreaElement).value), "Side draft " + sideText);
		assert.equal(await page.$eval(editor, el => el.textContent), draft);
		assert.deepEqual(uploads, ["/api/stt/transcribe/sensevoice", "/api/stt/transcribe/sensevoice"]);
		assert.equal(requests.length, 1, "recording and stopping must never submit an answer or ask the tutor");
		await api(modelPath, undefined, "DELETE");
		assert.deepEqual((await (await api("/api/settings")).json()).availableEngines, []);
		assert.equal((await (await api(statusPath)).json()).model.state, "missing");
	} finally { await browser.close(); }
});

test("packaged Windows DSH · an open teaching check keeps reading and answer dictation separate", {
	timeout: 120_000,
	skip: process.platform !== "win32" || !process.env.LH_DSH_VOICE_MODEL ? "Requires Windows with LH_DSH_VOICE_MODEL set" : false,
}, async t => {
	const fixture = await tutorFixture(t, n => {
		if (n === 1) return { name: "probe_done", input: { assessment: { strands: [{ strand: "状态更新", assessment: "能描述节点的行为。" }] } } };
		if (n === 2) return { name: "plan_init", input: { mermaid: "graph TD\nstate[状态更新]" } };
		if (n === 3) return "开始学习状态更新。";
		if (n === 4) return { name: "explain", text: "写入一个字段时，看看另一个字段会怎样。", input: {
			nodeId: "state", type: "check", question: "一个节点更新 `output`，下一个节点只追加 `messages`。哪个字段保留原值？",
			correctAnswer: "output 保留上次写入的值。",
		} };
		return "已收到作答。";
	});
	const { api, base, headers, data, select, workspace } = await desktopFixture(t, fixture);
	const folder = resolve(fixture.home, "课堂演示");
	await mkdir(folder);
	const space = await select(await realpath(folder));
	const { revision } = await (await api("/api/dsh-providers")).json();
	const provider = "local-teacher";
	await api("/api/dsh-providers", { action: "add", provider, name: "Local", baseURL: fixture.endpoint,
		api: "openai-completions", revision, models: ["tutor"], vision: false, key: "local-fixture" });
	await api("/api/settings/models", { strong: { model: { provider, id: "tutor" } } }, "PUT");
	const { id } = await (await api("/api/chats", { title: "状态更新", workspace: { space: space.id, mode: "learn", permission: "read-only" } })).json();
	await workspace({ action: "course", course: id, mode: "learn", permission: "read-only", notes: false });
	const models = resolve(data, "dictation", "models", "sensevoice");
	await mkdir(models, { recursive: true });
	for (const file of ["model.int8.onnx", "tokens.txt"]) {
		await copyFile(resolve(process.env.LH_DSH_VOICE_MODEL!, file), resolve(models, file));
	}
	assert.equal((await (await api("/api/stt/local?engine=sensevoice")).json()).model.state, "ready");
	for (const text of ["讲一讲状态更新", "好，继续。", "请出题。"]) {
		if (fixture.requests.length >= 4) break;
		await api("/api/chat", { chatId: id, input: { type: "text", text } });
		assert.match(await (await api("/api/chats/" + id + "/stream")).text(), /\[DONE\]/);
	}
	assert.equal(fixture.requests.length, 4);
	const audio = resolve(fixture.home, "spoken-draft.wav");
	synthesizeWindowsSpeech(audio);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({
		headless: true, defaultViewport: { width: 1360, height: 900 },
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
		args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + audio],
	});
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(15_000);
		const uploads: string[] = [];
		const local = "/api/stt/transcribe/sensevoice";
		await page.setRequestInterception(true);
		page.on("request", request => {
			const url = new URL(request.url());
			if (url.origin !== base) return void request.abort();
			if (url.pathname.startsWith("/api/stt/transcribe/") || url.pathname === "/api/stt/token") uploads.push(url.pathname);
			void request.continue({ headers: { ...request.headers(), ...headers } });
		});
		const sel = (key: string) => '[data-testid="' + key + '"]';
		const notes = sel("reading-thinking-field") + ' [contenteditable="true"]';
		const answer = sel("answer-field") + ' [contenteditable="true"]';
		const readingMic = sel("reading-dictation-toggle"), toolbarMic = sel("dictation-toggle");
		const read = (selector: string) => page.$eval(selector, el => el.textContent);
		const dictate = async (target: string, blocked: string, typeInto: string, text: string) => {
			await page.locator(target).click();
			await page.waitForSelector((target === readingMic ? sel("reading-thinking-field") : sel("dictation-bar")) + " " + sel("dictation-clock"));
			await page.waitForSelector(blocked + ":disabled");
			// The other field receives keyboard input during recording. Moving
			// focus must not retarget the audio or submit either draft.
			await page.locator(typeInto).click();
			await page.keyboard.press("End");
			await page.keyboard.sendCharacter(text);
			const folder = process.env.LH_DSH_SCREENSHOTS;
			if (folder && target === readingMic) {
				await page.screenshot({ path: resolve(folder, "reading-notes-recording.png") as `${string}.png` });
			}
			await wait(5500);
			const [res] = await Promise.all([page.waitForResponse(r => r.url() === base + local), page.locator(target).click()]);
			assert.ok(res.ok());
			const transcript = (await res.json()).text as string;
			assert.ok(transcript.length > 1);
			return transcript;
		};
		await page.goto(base + "/chat/" + id);
		await page.waitForSelector(notes, { visible: true });
		if (await page.$(sel("teach-check-reveal"))) await page.locator(sel("teach-check-reveal")).click();
		await page.waitForSelector(answer, { visible: true });
		const picker = sel("dsh-voice-picker");
		await page.waitForSelector(picker, { visible: true });
		assert.equal((await read(picker))?.trim(), "本机");
		assert.equal(await page.$eval(picker, el => el.getAttribute("title")), null);
		await page.locator(picker).hover();
		await page.waitForSelector('[data-slot="tooltip-content"]', { visible: true });
		assert.match(await page.$eval('[data-slot="tooltip-content"]', el => el.textContent ?? ""), /SenseVoice/);
		// A disconnected device remains selected until an explicit change.
		// Opening the page to inspect that state must not capture any audio.
		const deviceKey = "dsh.voice.inputDevice";
		await page.evaluate(k => localStorage.setItem(k, "missing-test-device"), deviceKey);
		await page.locator(sel("settings-entry")).click();
		await page.locator(sel("settings-nav-voice")).click();
		await page.waitForSelector(sel("voice-device-missing"), { visible: true });
		assert.equal(await page.evaluate(k => localStorage.getItem(k), deviceKey), "missing-test-device");
		await page.locator(sel("voice-device")).click();
		await page.locator(sel("voice-device-menu") + ' button[value=""]').click();
		await page.waitForSelector(sel("voice-device-missing"), { hidden: true });
		assert.equal(await page.evaluate(k => localStorage.getItem(k), deviceKey), null);
		await page.locator(sel("settings-close")).click();
		// Recording failures must not replace the toolbar with a truncated
		// message, hide the selected service or cause an automatic upload.
		await page.evaluate(() => Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
			configurable: true, async value() { throw new DOMException("Test device busy", "NotReadableError"); },
		}));
		await page.locator(toolbarMic).click();
		const notice = sel("dictation-notice");
		await page.waitForSelector(notice, { visible: true });
		assert.match(await read(notice) ?? "", /占用/);
		assert.equal(await read(toolbarMic), "");
		assert.equal(await page.$eval(picker + " .truncate", el => el.scrollWidth <= el.clientWidth + 1), true);
		await page.locator(notice + " button").click();
		await page.waitForSelector(notice, { hidden: true });
		await page.evaluate(() => Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia"));
		assert.deepEqual(uploads, []);
		await page.locator(notes).click();
		await page.keyboard.sendCharacter("先看顺序。");
		await page.locator(readingMic).click();
		await page.locator(sel("reading-dictation-cancel")).click();
		await page.waitForSelector(toolbarMic + ":enabled");
		assert.equal(await read(notes), "先看顺序。");
		assert.deepEqual(uploads, []);
		const first = await dictate(readingMic, toolbarMic, answer, "保留。");
		await page.waitForFunction((s, text) => document.querySelector(s)?.textContent === text, {}, notes, "先看顺序。 " + first);
		assert.equal(await read(answer), "保留。");
		const second = await dictate(toolbarMic, readingMic, notes, "检查。");
		await page.waitForFunction((s, text) => document.querySelector(s)?.textContent === text, {}, answer, "保留。 " + second);
		const expectedNotes = "先看顺序。 " + first + "检查。";
		assert.equal(await read(notes), expectedNotes);
		assert.deepEqual(uploads, [local, local]);
		assert.equal(fixture.requests.length, 4);
		const post = page.waitForRequest(r => r.url() === base + "/api/chat" && r.method() === "POST");
		await page.locator(answer).click();
		await page.keyboard.press("Enter");
		const { input } = JSON.parse((await post).postData()!);
		assert.equal(input.type, "answer");
		assert.equal(input.answer.readingThinking, expectedNotes);
		assert.equal(input.answer.text, "保留。 " + second);
		await page.waitForFunction(() => document.body.innerText.includes("已收到作答。"));
	} finally { await browser.close(); }
});
