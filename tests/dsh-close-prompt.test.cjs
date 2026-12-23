const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { setImmediate: tick } = require("node:timers/promises");
const { showClosePrompt } = require("../electron/dsh-close-prompt.cjs");

function fixture({ ask = true, parent, fail = false } = {}) {
	const controller = new AbortController();
	let win;
	class BrowserWindow extends EventEmitter {
		constructor(options) {
			super();
			win = this;
			this.options = options;
			this.webContents = Object.assign(new EventEmitter(), {
				mainFrame: {}, getURL: () => this.page,
				session: { webRequest: { onBeforeRequest: handler => { this.request = handler; } } },
				setWindowOpenHandler: handler => { this.open = handler; },
			});
		}
		removeMenu() {}
		show() { this.shown = true; }
		focus() {}
		async loadURL(page) { this.page = page; if (fail) throw Error("load"); }
		isDestroyed() { return !!this.destroyed; }
		destroy() { this.destroyed = true; this.emit("closed"); }
		submit(query, extra = {}) {
			let blocked = false;
			this.webContents.emit("will-navigate", {
				url: `https://close.invalid/?${query}`, isMainFrame: true,
				frame: this.webContents.mainFrame, initiator: this.webContents.mainFrame,
				preventDefault() { blocked = true; }, ...extra,
			});
			assert.ok(blocked);
		}
	}
	const result = showClosePrompt({ BrowserWindow, parent, ask, signal: controller.signal,
		colors: { color: "#abc", symbolColor: "#222" }, readWarning: false });
	return { win, result, controller };
}

test("offline, unprivileged modal only accepts a single exact, self-initiated decision after paint", async () => {
	const parent = {};
	const { win, result } = fixture({ parent });
	assert.equal(win.options.parent, parent);
	assert.equal(win.options.modal, true);
	assert.equal(win.options.backgroundColor, "#abc");
	const prefs = win.options.webPreferences;
	assert.ok(prefs.sandbox && prefs.contextIsolation && prefs.partition && !prefs.partition.startsWith("persist:"));
	assert.ok(!prefs.nodeIntegration && !prefs.javascript && !prefs.preload);
	assert.equal(win.open().action, "deny");
	win.request({ url: "https://close.invalid/" }, value => assert.ok(value.cancel));
	win.submit("action=exit");
	win.emit("ready-to-show"); await tick();
	assert.ok(win.shown);
	win.submit("action=exit", { initiator: {} });
	win.submit("action=exit", { isMainFrame: false });
	win.submit("action=exit&action=tray");
	win.submit("action=exit", { url: "https://other.invalid/?action=exit" });
	win.submit("action=tray&remember=1");
	win.submit("action=exit");
	assert.deepEqual(await result, { response: 1, checkboxChecked: true });
	assert.ok(win.isDestroyed());
});

test("unparented exit confirmation refuses remember and tray", async () => {
	const { win, result } = fixture({ ask: false });
	assert.equal(win.options.parent, undefined);
	win.emit("ready-to-show"); await tick();
	win.submit("action=tray");
	win.submit("remember=1&action=exit");
	win.submit("action=exit");
	assert.deepEqual(await result, { response: 0, checkboxChecked: false });
});

test("cancellation, Escape, restore and destruction do not cause fallback", async () => {
	for (const route of ["cancel", "escape", "restore", "destroy"]) {
		const { win, result, controller } = fixture();
		if (route === "restore") controller.abort();
		if (route === "destroy") win.destroy();
		win.emit("ready-to-show"); await tick();
		if (route === "cancel") win.submit("remember=1&action=cancel");
		if (route === "escape") win.webContents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "Escape" });
		assert.deepEqual(await result, { response: 2, checkboxChecked: false });
		assert.ok(win.isDestroyed());
	}
});

test("failed load, renderer loss or paint timeout destroys the host before fallback", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const route of ["load", "gone", "timeout"]) {
		const { win, result } = fixture({ fail: route === "load" });
		if (route === "gone") win.webContents.emit("render-process-gone");
		if (route === "timeout") t.mock.timers.tick(5000);
		await assert.rejects(result, /unavailable/);
		assert.ok(win.isDestroyed());
	}
});
