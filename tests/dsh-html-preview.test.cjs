"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const { test } = require("node:test");
const { registerWorkspace } = require("../electron/dsh-workspace.cjs");
const { trustedSender } = require("../electron/chatgpt-ipc.cjs");

const origin = "http://127.0.0.1:43210";
const source = "<title>Slider</title><input type=range>";
const open = "lh:workspace:preview-html", close = "lh:workspace:close-html";

function fixture({ preload = false, loadError = false } = {}) {
	const sessions = [], previews = [], handlers = new Map();
	const session = {
		fromPartition(name, options) {
			const isolated = Object.assign(new EventEmitter(), {
				name, options, storagePath: null, isPersistent: () => false, getPreloadScripts: () => preload ? [{}] : [],
				enableNetworkEmulation(settings) { this.emulation = settings; },
				setPermissionCheckHandler(fn) { this.check = fn; },
				setPermissionRequestHandler(fn) { this.request = fn; },
				setDevicePermissionHandler(fn) { this.device = fn; },
				setDisplayMediaRequestHandler(fn) { this.media = fn; },
				protocol: {
					handle(scheme, fn) { this.scheme = scheme; this.read = fn; },
					unhandle(scheme) { assert.equal(scheme, this.scheme); delete this.read; },
				},
				webRequest: {
					onBeforeRequest(filter, fn) { assert.deepEqual(filter.urls, ["<all_urls>"]); this.before = fn; },
				},
			});
			sessions.push(isolated);
			return isolated;
		},
	};
	class BrowserWindow extends EventEmitter {
		static fromWebContents(sender) { return sender.owner; }
		constructor(options) {
			super();
			this.options = options;
			this.webContents = Object.assign(new EventEmitter(), {
				owner: this, mainFrame: { url: origin + "/chat/new" },
				setWindowOpenHandler(handler) { this.popup = handler; },
				setWebRTCIPHandlingPolicy(policy) { this.rtc = policy; },
				getURL() { return this.mainFrame.url; },
			});
			if (options) previews.push(this);
		}
		setMenu(menu) { this.menu = menu; }
		isDestroyed() { return !!this.destroyed; }
		destroy() { this.destroyed = true; this.emit("closed"); }
		show() { this.visible = true; }
		async loadURL(url) {
			if (loadError) throw new Error("synthetic load failure");
			this.webContents.mainFrame.url = url;
			this.response = this.options.webPreferences.session.protocol.read(new Request(url));
		}
	}
	const owner = new BrowserWindow(), other = new BrowserWindow();
	registerWorkspace({
		ipcMain: { handle(name, fn) { handlers.set(name, fn); } }, BrowserWindow, session,
		trustedAppWindows: new Set([owner, other]), trustedSender, origin,
	});
	const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
	const invoke = async (name, win, ...args) => handlers.get(name)(event(win), ...args);
	return { owner, other, sessions, previews, invoke, handlers, event };
}

test("only a trusted owner can start a preview with a UUID, a filename and a bounded HTML snapshot", async () => {
	const { owner, invoke, handlers, event, previews, sessions } = fixture();
	const ticket = randomUUID();
	for (const name of [open, close]) {
		assert.throws(() => handlers.get(name)({ ...event(owner), senderFrame: { url: origin } }, ticket), /Untrusted/);
	}
	for (const args of [
		["invalid", "x.html", source], [ticket, "a/b.html", source], [ticket, "C:\\a.htm", source],
		[ticket, "diagram.htm.txt", source], [ticket, "x\n.html", source], [ticket, "x.html", null],
		[ticket, "x.htm", "中".repeat(700000)],
	]) await assert.rejects(invoke(open, owner, ...args), /Invalid HTML/);
	assert.equal(previews.length + sessions.length, 0);
	const unclean = fixture({ preload: true });
	await assert.rejects(unclean.invoke(open, unclean.owner, ticket, "x.html", source), /could not be displayed/);
	assert.equal(unclean.previews.length, 0);
});

test("one offline response supports inline scripts, styles and embedded images without a desktop bridge", async () => {
	const { owner, invoke, previews, sessions } = fixture();
	let resolved = false;
	const pending = invoke(open, owner, randomUUID(), "演示.HTM", source).then(() => { resolved = true; });
	await tick();
	const win = previews[0], isolated = sessions[0], contents = win.webContents;
	assert.equal(win.visible, true);
	assert.equal(resolved, false);
	assert.equal(win.options.parent, owner);
	assert.match(win.options.title, /DSH.*演示\.HTM/);
	assert.equal(win.menu, null);
	assert.doesNotMatch(isolated.name, /^persist:/);
	assert.equal(isolated.options.cache, false);
	assert.deepEqual(isolated.emulation, { offline: true });
	const prefs = win.options.webPreferences;
	assert.equal(prefs.session, isolated);
	assert.equal(prefs.preload, undefined);
	for (const key of ["sandbox", "webSecurity", "contextIsolation", "disableDialogs"]) assert.equal(prefs[key], true);
	for (const key of ["nodeIntegration", "nodeIntegrationInWorker", "nodeIntegrationInSubFrames", "webviewTag", "devTools", "navigateOnDragDrop"]) assert.equal(prefs[key], false);
	assert.equal(isolated.check(), false);
	assert.equal(isolated.device(), false);
	assert.equal(await new Promise(reply => isolated.request(contents, "media", reply)), false);
	assert.equal(await new Promise(reply => isolated.media({}, reply)), null);
	assert.deepEqual(contents.popup({}), { action: "deny" });
	for (const [target, events] of [[isolated, ["will-download"]], [win, ["page-title-updated"]],
		[contents, ["will-navigate", "will-frame-navigate", "will-redirect", "will-attach-webview", "will-prevent-unload"]]]) {
		for (const name of events) {
			let blocked = false;
			target.emit(name, { preventDefault() { blocked = true; } });
			assert.ok(blocked, name);
		}
	}
	const url = contents.getURL();
	assert.equal(new URL(url).protocol, isolated.protocol.scheme + ":");
	assert.equal(await win.response.text(), source);
	assert.equal(win.response.headers.get("referrer-policy"), "no-referrer");
	const policy = win.response.headers.get("content-security-policy").split("; ");
	for (const directive of ["sandbox allow-scripts", "default-src 'none'", "connect-src 'none'", "form-action 'none'",
		"base-uri 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:"]) assert.ok(policy.includes(directive));
	assert.equal(isolated.protocol.read(new Request(url)).status, 403, "snapshot is served once");
	const check = async overrides => new Promise(reply => isolated.webRequest.before({ url, resourceType: "mainFrame", method: "GET", ...overrides }, reply));
	for (const entry of [{ url: origin }, { url: "https://example.invalid" }, { method: "POST" }, { resourceType: "subFrame" }]) {
		assert.ok((await check(entry)).cancel);
	}
	await assert.rejects(invoke(close, win, randomUUID()), /Untrusted/);
	win.destroy();
	await pending;
	assert.equal(isolated.protocol.read, undefined);
	assert.equal(owner.webContents.listenerCount("did-start-navigation"), 0);
});

test("each owner has one isolated preview and only the current ticket closes it", async () => {
	const { owner, other, invoke, previews, sessions } = fixture();
	const a = randomUUID(), b = randomUUID();
	const first = invoke(open, owner, a, "first.html", source);
	const second = invoke(open, owner, b, "second.html", source);
	await first;
	const separate = invoke(open, other, a, "third.html", source);
	await tick();
	assert.ok(previews[0].isDestroyed());
	assert.equal(new Set(sessions.map(s => s.name)).size, 3);
	await invoke(close, owner, a);
	await invoke(close, other, b);
	await assert.rejects(invoke(open, owner, b, "same.html", source), /Invalid HTML/);
	assert.ok(!previews[1].isDestroyed() && !previews[2].isDestroyed());
	await invoke(close, owner, b);
	await second;
	assert.ok(previews[1].isDestroyed());
	assert.ok(!previews[2].isDestroyed());
	other.destroy();
	await separate;
	assert.ok(previews[2].isDestroyed());
});

test("navigation, renderer loss and setup failures clean up all preview resources", async () => {
	for (const mode of ["navigate", "lost-owner", "lost-preview", "load-error"]) {
		const { owner, invoke, previews, sessions } = fixture({ loadError: mode === "load-error" });
		const done = invoke(open, owner, randomUUID(), "x.html", source);
		const child = previews[0];
		owner.webContents.emit("did-start-navigation", { isMainFrame: false });
		assert.equal(child.isDestroyed(), false);
		if (mode === "navigate") owner.webContents.emit("did-start-navigation", { isMainFrame: true });
		if (mode === "lost-owner") owner.webContents.emit("render-process-gone");
		if (mode === "lost-preview") child.webContents.emit("render-process-gone");
		if (mode === "lost-preview" || mode === "load-error") await assert.rejects(done, /could not be displayed/);
		else await done;
		assert.equal(child.isDestroyed(), true);
		assert.equal(sessions[0].protocol.read, undefined);
		assert.equal(owner.listenerCount("closed"), 0);
		assert.deepEqual(owner.webContents.eventNames(), []);
	}
});
