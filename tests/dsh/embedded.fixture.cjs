"use strict";

// Run only in a clean test Electron distribution. Load the installer output's
// own main, preload, web bundle, DSH worker and node.exe. The window stays
// hidden and the isolated picker returns two existing fixture directories.
const { app, BrowserWindow, dialog, shell, session } = require("electron");
const { dirname, join, basename } = require("node:path");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
const assert = require("node:assert/strict");
const base = process.env.APPDATA;
const resources = dirname(process.env.LH_DSH_SMOKE_SERVER);
const endpoint = process.env.LH_DSH_TEST_ENDPOINT;
const fixture = join(resources, "app.asar", "electron/main.cjs");
const report = part => console.log("[embedded] " + part);
assert.ok(/^lh-dsh-/u.test(basename(base)) && base === process.env.USERPROFILE && existsSync(fixture));
assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
Object.defineProperty(process, "resourcesPath", { value: resources });
app.setPath("appData", base);
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("lang", "zh-CN");
const audio = process.env.LH_DSH_FAKE_WAV;
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
if (audio) {
	assert.equal(audio, join(base, "voice.wav"));
	app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
	app.commandLine.appendSwitch("use-file-for-fake-audio-capture", audio);
}
const spaces = ["高数测试", "物理测试"].map(name => join(base, name));
for (const space of spaces) mkdirSync(space, { recursive: true });
let selected = 0;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [spaces[selected++]] });
dialog.showErrorBox = () => { report("unexpected error dialog"); app.exit(3); };
shell.openExternal = () => { report("unexpected external launch"); app.exit(4); };
app.on("browser-window-created", (_e, win) => {
	win.show = win.focus = () => {};
	win.webContents.setBackgroundThrottling(false);
	win.setContentSize(1320, 864);
});

async function until(check, label, n = 220) {
	for (let i = 0; i < n; i++) { if (await check()) return; await wait(135); }
	throw new Error(label);
}
async function shot(contents, name) {
	if (!process.env.LH_DSH_SCREENSHOTS) return;
	const frame = await contents.capturePage(undefined, { stayHidden: true }).catch(() => null);
	if (!frame) return; // A hidden GPU surface need not have a readable frame.
	if (!frame.isEmpty()) writeFileSync(join(process.env.LH_DSH_SCREENSHOTS, name + ".png"), frame.toPNG());
}
async function verify() {
	const windows = () => BrowserWindow.getAllWindows();
	await until(() => windows().length === 1 && windows()[0].webContents.getURL().startsWith("http://127.0.0.1:"), "window");
	const win = windows()[0];
	const page = win.webContents;
	const run = source => page.executeJavaScript(source, true);
	const dock = () => win.contentView.children.find(child => child.webContents && child.webContents !== page);
	const click = (id) => run('document.querySelector(\'[data-testid="' + id + '"]\')?.click()');
	const visible = id => run('Boolean(document.querySelector(\'[data-testid="' + id + '"]\')?.getClientRects().length)');
	await until(() => visible("dsh-native"), "native action");
	assert.equal(await run("location.pathname"), "/chat/new");
	report("preload ready");
	// No personal configuration. Add one local fake service to exercise the
	// desktop's authenticated requests before opening the native client.
	assert.equal(await run('(' + (async function configure(url) {
		const response = await fetch("/api/dsh-providers");
		if (!response.ok) return "providers " + response.status;
		const panel = await response.json();
		const provider = "local-test";
		const add = await fetch("/api/dsh-providers", { method: "POST",
			headers: { "Content-Type": "application/json", "X-LH-Provider-Edit": "1" },
			body: JSON.stringify({ action: "add", provider, name: "本机测试", baseURL: url, api: "openai-completions",
				models: ["tutor"], vision: false, revision: panel.revision, key: "local-fixture" }) });
		if (!add.ok) return "add " + add.status;
		const saved = await fetch("/api/settings/models", { method: "PUT", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ strong: { model: { provider, id: "tutor" } } }) });
		if (!saved.ok) return "selection " + saved.status;
		return (await saved.json()).primaryWarning ? "native default missing" : "ok";
	}).toString() + ')(' + JSON.stringify(endpoint) + ')'), "ok");
	await click("dsh-add-space");
	await until(() => run('document.querySelector(".ds-path")?.innerText?.includes("高数测试")'), "first folder");
	report("selected folder");
	// Chromium download tests alone cannot verify the packaged shell's blob
	// policy or suggested filenames. Keep both downloads in this fixture.
	await click("dsh-retest");
	await until(() => visible("retest-mobile"), "phone export available in an empty workspace");
	await click("retest-mobile");
	await until(() => visible("mobile-plugin"), "local mobile tools");
	for (const tool of ["plugin", "editor"]) {
		const asset = JSON.parse(readFileSync(join(resources, "server", "standalone", "public", "learnh-phone", tool + ".json"), "utf8"));
		assert.match(asset.name, tool === "plugin" ? /^dsh-go-learnh-\d+\.\d+\.\d+\.tgz$/u : /^LearnH-editor\.html$/u);
		const dest = join(base, asset.name);
		let outcome, filename;
		const intercept = (event, item, contents) => {
			if (contents !== page) { event.preventDefault(); outcome = "wrong owner"; return; }
			filename = item.getFilename();
			item.setSavePath(dest);
			item.once("done", (_e, state) => { outcome = state; });
		};
		page.session.on("will-download", intercept);
		try {
			await click("mobile-" + tool);
			await until(() => outcome, "desktop download " + tool);
			assert.equal(outcome, "completed");
			assert.equal(filename, asset.name);
			assert.equal(createHash("sha256").update(readFileSync(dest)).digest("hex"), asset.sha256);
		} finally { page.session.off("will-download", intercept); }
	}
	await click("mobile-back");
	await until(async () => !await visible("retest-mobile-dialog"), "phone export closed");
	await click("retest-close");
	await until(async () => !await visible("dsh-retest-dialog"), "retest closed");
	report("Android plugin and offline editor match bundled bytes");
	await run('location.href = "/"; void 0');
	await until(() => run('location.pathname === "/" && !!document.querySelector(\'[data-testid="home-mode-switch"]\')'), "graph accessible");
	await until(() => run('document.querySelector(".ds-path")?.innerText?.includes("高数测试")'), "selected after navigation");
	await click("new-session");
	await until(() => run('location.pathname === "/chat/new" && !!document.querySelector(".ds-path")'), "return from graph");
	const editor = 'document.querySelector(\'[data-testid="composer"] [contenteditable="true"]\')';
	await until(() => run('location.pathname === "/chat/new" && !!' + editor), "composer");
	await run(editor + '.focus(); document.execCommand("insertText", false, "保留课堂草稿")');
	await until(() => run(editor + '?.textContent.includes("保留课堂草稿")'), "draft");
	await click("dsh-native");
	await until(() => !!dock(), "first native view", 420);
	const view = dock();
	const native = view.webContents;
	const nativeRun = s => native.executeJavaScript(s, true);
	assert.equal(windows().length, 1);
	assert.notEqual(native.session, session.defaultSession);
	assert.ok(/^http:\/\/127\.0\.0\.1:\d+\//.test(native.getURL()) && !new URL(native.getURL()).search);
	assert.equal(await nativeRun("typeof window.lh"), "undefined");
	assert.equal(await nativeRun("typeof require"), "undefined");
	await until(() => nativeRun('document.body.innerText.length > 20'), "native content");
	await wait(600);
	await until(() => nativeRun('document.documentElement.lang === "zh-CN"'), "native defaults to Chinese");
	report("native page loaded");
	await shot(native, "classroom-native");
	const openList = async () => {
		await nativeRun('Array.from(document.querySelectorAll("button")).find(b => /^(打开侧边栏|Open sidebar)$/i.test(b.title || b.ariaLabel))?.click()');
		await wait(450);
	};
	// This fresh profile has no acknowledgement yet. The DSH notice loads
	// asynchronously and keeps the editor inert until its settings write
	// finishes. Opening the drawer during that write can stack two dialogs.
	const welcome = 'Array.from(document.querySelectorAll("dialog button,[role=dialog] button")).find(b => b.getClientRects().length && /^(继续|Continue)$/i.test(b.innerText.trim()))';
	await until(() => nativeRun("(" + welcome + ")?.disabled === false"), "welcome notice");
	await nativeRun("(" + welcome + ").click()");
	await until(() => nativeRun("!(" + welcome + ")"), "welcome notice dismissed");
	await openList();
	await until(() => nativeRun('document.body.innerText.includes("高数测试")'), "first native workspace", 34);
	await until(() => nativeRun('document.body.innerText.includes("tutor")'), "shared default model", 36);
	assert.ok(await nativeRun('document.body.innerText.includes("插件") && document.body.innerText.includes("自动化任务")'));
	report("isolated DSH UI, selected model and native tools");
	const compose = 'Array.from(document.querySelectorAll("[data-composer-input][contenteditable=true]")).find(e => e.getClientRects().length && !e.closest("[inert]"))';
	// DSH opens a modal workspace drawer on narrow surfaces.
	if (await nativeRun('!!document.querySelector("[data-composer-input]")?.closest("[inert]")')) {
		await nativeRun('Array.from(document.querySelectorAll("button")).find(b => /^(收起侧边栏|Close sidebar|Collapse sidebar)$/i.test(b.title || b.ariaLabel))?.click()');
	}
	await until(() => nativeRun("!!" + compose), "native editor", 25);
	native.focus();
	await nativeRun('(' + (function insert(el) {
		el.focus();
		const selection = window.getSelection();
		const range = document.createRange();
		range.selectNodeContents(el);
		range.collapse(false);
		selection.removeAllRanges();
		selection.addRange(range);
		const clipboardData = new DataTransfer();
		clipboardData.setData("text/plain", "原生窗口测试消息");
		el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles:true, cancelable:true }));
	}).toString() + ')(' + compose + ')');
	await wait(450);
	const pin = await run("window.lh.pinDshDictation()");
	assert.equal(typeof pin, "string", "only an editable native composer may be pinned");
	assert.equal(await run('window.lh.appendDshDictation("wrong", "不用发送")'), false);
	const transcript = () => nativeRun('/学习|数学|语音|测试音|mathematics|microphone|learning|test/i.test((' + compose + ').innerText)');
	const voiceButton = 'document.querySelector(\'[data-testid="dsh-native-voice"] [data-testid="dictation-toggle"]\')';
	const voice = async () => {
		await until(() => run('!!' + voiceButton + ' && !' + voiceButton + '.disabled'), "native voice mounted", 75);
		await run(voiceButton + ".click()");
		await until(() => run(voiceButton + '?.innerText.includes("停止")'), "native voice capture", 90);
		await wait(5200);
	};
	if (audio) {
		await voice();
		await run(voiceButton + ".click()");
		await until(transcript, "local audio in native draft", 88);
		assert.ok(await nativeRun('(' + compose + ').innerText.includes("原生窗口测试消息")'));
		assert.equal(await nativeRun('document.body.innerText.includes("本机测试通过")'), false);
		await until(() => run(voiceButton + '?.innerText.includes("语音输入")'), "idle voice action", 36);
		await wait(230);
		await shot(native, "native-voice-draft");
		await shot(win, "native-voice-window");
	} else assert.equal(await run('window.lh.appendDshDictation(' + JSON.stringify(pin) + ', "草稿")'), true);
	assert.equal(await run('window.lh.appendDshDictation(' + JSON.stringify(pin) + ', "重复草稿")'), false);
	const send = 'Array.from(document.querySelectorAll("button")).find(b => !b.disabled && /发送消息|Send message/i.test(b.ariaLabel || b.title))';
	await until(() => nativeRun("!!" + send), "native send control", 34);
	await nativeRun(send + ".click()");
	await until(() => nativeRun('document.body.innerText.includes("本机测试通过")'), "native response", 108);
	await shot(native,"classroom-native-reply");
	// Change the shared profile from the DSH UI. No direct profile file edits,
	// extra model calls, manual refresh, or switching the selected classroom model.
	await openList();
	const press = async (pattern) => {
		const button = `Array.from(document.querySelectorAll("button,[role=menuitem],[role=tab]"))
			.find(b => b.getClientRects().length && !b.closest("[inert]") &&
				[b.innerText?.trim(),b.title,b.ariaLabel].some(s => s && ${pattern}.test(s)))`;
		await until(() => nativeRun(`!!${button}`), "native settings " + pattern, 45);
		await nativeRun(button + ".click()");
	};
	await press(/^账号菜单$/);
	await press(/^设置/);
	await press(/^模型$/);
	await press(/^编辑 本机测试/);
	await press(/^添加模型$/);
	const change = async (name, value) => {
		const field = `document.querySelector('input[aria-label="${name}"]')`;
		await until(() => nativeRun(`!!${field}`), "native field " + name, 25);
		await nativeRun('(' + (function setField(el, text) {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, text);
			el.dispatchEvent(new Event("input", { bubbles:true }));
		}).toString() + ')(' + field + ',' + JSON.stringify(value) + ')');
		await wait(100);
	};
	const catalogs = () => run('performance.getEntriesByType("resource").filter(r => r.name.endsWith("/api/models")).length');
	await change("模型 ID 2", "native-helper");
	await change("显示名称 2", "助教模型");
	await change("上下文窗口 2", "64K");
	const before = await catalogs();
	await press(/^保存$/);
	await until(() => nativeRun('document.body.innerText.includes("已保存 本机测试")'), "native settings save", 45);
	await press(/^关闭$/);
	assert.equal(view.getBounds().y, 52);
	win.setContentSize(1044, 746);
	await until(() => view.getBounds().width === win.getContentSize()[0] && view.getBounds().height === win.getContentSize()[1] - 52, "resize");
	await click("dsh-back");
	await until(() => !dock(), "return to lesson");
	await until(async () => (await catalogs()) > before, "classroom model refresh", 65);
	await click("stats-model");
	await until(() => visible("model-option-native-helper"), "native model in classroom");
	assert.ok(await run('document.querySelector(\'[data-testid="stats-model"]\').innerText.includes("tutor")'));
	await click("stats-model");
	const metadata = await run('(' + (async function renameProvider() {
		const panel = await fetch("/api/dsh-providers").then(r => r.json());
		const row = panel.rows.find(p => p.id === "local-test");
		const saved = await fetch("/api/dsh-providers", { method:"POST",
			headers: { "Content-Type":"application/json", "X-LH-Provider-Edit":"1" },
			body: JSON.stringify({ action:"edit", provider:row.id, revision:row.revision, name:"测试改名",
				api:row.api, models:row.models, baseURL:row.baseURL, vision:row.vision, key:"" }) });
		if (!saved.ok) return saved.status;
		const catalog = await fetch("/api/models").then(r => r.json());
		const helper = catalog.models.find(m => m.id === "native-helper");
		return helper && [helper.name, helper.contextWindow];
	}).toString() + ')()');
	assert.deepEqual(metadata, ["助教模型", 64000]);
	report("native profile updates and model settings preserved");
	assert.equal(await run('fetch("/api/chats").then(r => r.json()).then(body => body.chats.length)'), 0);
	assert.ok(await run(editor + '?.textContent.includes("保留课堂草稿")'));
	await click("dsh-native");
	await until(() => !!dock(), "reattach");
	assert.equal(dock().webContents.id, native.id);
	assert.ok(await nativeRun('document.body.innerText.includes("本机测试通过")'));
	if (audio) {
		// Switch using DSH's real sidebar while audio is still being recorded.
		const prepareEditor = async () => {
			if (await nativeRun('!!document.querySelector("[data-composer-input]")?.closest("[inert]")')) {
				await nativeRun('Array.from(document.querySelectorAll("button")).find(b => /^(收起侧边栏|Close sidebar|Collapse sidebar)$/i.test(b.title || b.ariaLabel))?.click()');
			}
			await until(() => nativeRun("!!" + compose), "voice editor");
		};
		await prepareEditor();
		await voice();
		const owner = '(' + compose + ').closest("[data-conversation-session]")';
		const sessionId = await nativeRun(owner + '.getAttribute("data-conversation-session")');
		await openList();
		const newSession = 'Array.from(document.querySelectorAll("button")).find(b => /在“高数测试”中新建会话|New session in 高数测试/.test(b.ariaLabel))';
		await until(() => nativeRun("!!" + newSession), "DSH new session", 25);
		await nativeRun(newSession + ".click()");
		await wait(500);
		await prepareEditor();
		await until(async () => {
			const active = await nativeRun(owner + '.getAttribute("data-conversation-session")');
			return !!active && active !== sessionId;
		}, "DSH conversation changed", 54);
		await run(voiceButton + ".click()");
		const held = 'document.querySelector(\'[data-testid="dsh-native-voice"] input\')';
		await until(() => run(held + '?.value.length > 0'), "voice kept after session change", 86);
		assert.equal(await transcript(), false);
		await wait(220);
		await shot(win, "native-voice-held");
		await run(held + ".nextElementSibling.click()");
		await until(transcript, "manual draft insert", 35);
		assert.equal(await run('performance.getEntriesByType("resource").filter(e => e.name.includes("/api/stt/transcribe/") && !e.name.endsWith("/sensevoice")).length'), 0);
		report("native voice draft and switching");
	}
	const pendingVoice = await run("window.lh.pinDshDictation()");
	await click("dsh-back");
	await until(() => !dock(), "detach");
	assert.equal(await run('window.lh.appendDshDictation(' + JSON.stringify(pendingVoice) + ', "已返回课堂")'), false);
	assert.equal(await run("document.documentElement.lang"), "zh-CN");
	await click("settings-entry");
	await until(() => visible("settings-nav-general"), "settings dialog");
	await click("settings-nav-general");
	await until(() => visible("ui-language-en"), "language picker");
	await click("ui-language-en");
	await until(() => run('document.documentElement.lang === "en" && document.body.innerText.includes("Interface language")'), "English UI");
	await click("settings-close");
	await until(async () => !await visible("settings-dialog"), "settings closed");
	await click("dsh-add-space");
	await until(() => run('document.querySelector(".ds-path")?.innerText?.includes("物理测试")'), "second folder");
	await click("dsh-native");
	await until(() => !!dock(), "second native view");
	assert.equal(dock().webContents.id, native.id);
	await until(() => nativeRun('document.documentElement.lang === "en"'), "native uses English");
	await openList();
	await until(() => nativeRun('document.body.innerText.includes("物理测试")'), "second native workspace", 50);
	await click("dsh-back");
	await until(() => !dock(), "close");
	assert.equal(selected, 2);
	assert.ok(await run(editor + '?.textContent.includes("保留课堂草稿")'));
	assert.equal(win.isVisible(), false);
	report("PASS");
}
// The audio path includes two live recordings and local transcription.
const deadline = setTimeout(() => { report("timeout"); app.exit(7); }, audio ? 175000 : 115000);
try {
	require(fixture);
	void verify().then(() => {
		clearTimeout(deadline);
		app.quit();
	}, e => {
		report("failure " + String(e?.message).split("\n")[0].slice(0,150).replace(/https?:\S+/g,"[address]"));
		report(e?.stack?.split("\n").find(line => line.includes("embedded.fixture"))?.split("embedded.fixture").at(-1) || "trace unavailable");
		process.exitCode = 1;
		app.quit();
	});
} catch (e) {
	report("boot failure " + e.name + " " + (e.code || ""));
	app.exit(2);
}
