"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const { registerWindowCloseChecks } = require("../electron/window-close-checks.cjs");

const tick = () => new Promise(resolve => setImmediate(resolve));
const origin = "http://127.0.0.1:2000";
function fixture(timeout) {
	const ipcMain = new EventEmitter(), trustedAppWindows = new Set(), all = new Map();
	const checks = registerWindowCloseChecks({
		ipcMain, trustedAppWindows, origin, timeout, BrowserWindow: { fromWebContents: s => all.get(s) },
	});
	function create(trusted = true) {
		const contents = new EventEmitter(), win = new EventEmitter(), messages = [];
		contents.mainFrame = { url: origin + "/chat/new" };
		contents.send = (...args) => messages.push(args);
		const event = { sender: contents, senderFrame: contents.mainFrame };
		Object.assign(win, {
			webContents: contents, isVisible: () => false, isMinimized: () => false,
			show: () => { win.shown = true; }, focus: () => { win.focused = true; },
		});
		if (trusted) trustedAppWindows.add(win);
		all.set(contents, win);
		return { win, contents, messages, event,
			watch: (enabled = true) => ipcMain.emit("lh:close:watch", event, enabled),
			reply: (ok, ticket = messages.at(-1)[1]) => ipcMain.emit("lh:close:result", event, ticket, ok),
		};
	}
	return { ipcMain, checks, create };
}

test("only a currently trusted main frame can register and acknowledge its own editor", async () => {
	const { ipcMain, checks, create } = fixture();
	const first = create(), other = create(), foreign = create(false);
	foreign.watch();
	const subframe = { sender: first.contents, senderFrame: { url: origin } };
	ipcMain.emit("lh:close:watch", subframe, true);
	first.contents.mainFrame.url = "https://other.invalid/";
	first.watch();
	assert.equal(checks.prepare(), null);
	first.contents.mainFrame.url = origin;
	first.watch(); other.watch();
	let continued = 0, prevented = 0;
	const event = { preventDefault() { prevented++; } };
	assert.ok(checks.protect(event, () => continued++));
	assert.ok(checks.protect(event, () => continued++));
	assert.equal(prevented, 2);
	assert.equal(first.messages.length, 1);
	assert.equal(first.win.shown, true);
	assert.equal(first.win.focused, true);
	const [key, ticket] = first.messages[0];
	assert.equal(key, "lh:close:prepare");
	assert.deepEqual(first.messages[0], [key, ticket]);
	ipcMain.emit("lh:close:result", subframe, ticket, true);
	other.reply(true, ticket);
	foreign.reply(true, ticket);
	other.reply(true); await tick();
	assert.equal(continued, 0);
	first.reply(true); await tick();
	assert.equal(continued, 1);
});

test("failed save, rejected retry, reload, unregistration and timeout all keep the app open", async () => {
	const { checks, create } = fixture(40);
	const a = create(), b = create();
	a.watch(); b.watch();
	const save = checks.prepare(a.win);
	assert.equal(b.messages.length, 0);
	a.reply(false);
	assert.equal(await save, false);
	const next = checks.prepare(a.win);
	a.reply(true, a.messages[0][1]); a.reply("yes");
	assert.equal(await next, false);
	const closing = checks.prepare(a.win);
	a.contents.emit("did-navigate");
	assert.equal(await closing, false);
	a.watch();
	const teardown = checks.prepare(a.win);
	a.watch(false);
	assert.equal(await teardown, false);
	assert.equal(await checks.prepare(), false);
	b.reply(true);
	const retry = checks.prepare();
	b.reply(true);
	assert.equal(await retry, true);
	b.win.emit("closed");
	assert.equal(checks.watching(), false);
	assert.equal(checks.prepare(), null);
});

test("new windows, new owners, replacement frames and a retry invalidate a restart confirmation", async () => {
	const { checks, create } = fixture();
	const a = create();
	const empty = await checks.prepareUpdate();
	assert.ok(empty.current());
	assert.equal(checks.prepare(), null, "no editor retains synchronous quit");
	create(false).watch();
	assert.ok(empty.current(), "irrelevant windows cannot veto a restart");
	const b = create();
	assert.equal(empty.current(), false, "the new app window need not have activated yet");
	empty.release();
	const initial = await checks.prepareUpdate();
	a.watch();
	assert.equal(initial.current(), false);
	initial.release();
	const pending = checks.prepareUpdate();
	a.reply(true);
	const approved = await pending;
	assert.ok(approved.current());
	assert.equal(await checks.prepare(), false, "do not start an overlapping save during verification");
	b.watch(); b.watch(false);
	assert.equal(approved.current(), false, "registration churn cannot revive the original answer");
	approved.release();
	const retry = checks.prepareUpdate();
	approved.release();
	a.reply(true);
	const replacement = await retry;
	assert.ok(replacement.current());
	assert.equal(await checks.prepareUpdate(), false);
	a.contents.mainFrame = { url: origin };
	assert.equal(replacement.current(), false);
	replacement.release();
});

test("a revocation from one window cancels all-window exit even while another editor is still saving", async () => {
	const { checks, create } = fixture();
	const first = create(), second = create();
	first.watch(); second.watch();
	let closed = 0;
	checks.protect(null, () => closed++);
	first.reply(true);
	first.reply(false);
	first.reply(true); // No replay may restore a revoked decision.
	second.reply(true);
	await tick();
	assert.equal(closed, 0);
	const next = checks.prepareUpdate();
	first.reply(true); second.reply(true);
	const approval = await next;
	first.reply(false, first.messages[0][1]);
	second.reply(false, first.messages[1][1]);
	assert.ok(approval.current(), "old answers and other windows cannot revoke a new check");
	first.reply(false);
	assert.equal(approval.current(), false);
	approval.release();
	const single = checks.prepare(first.win);
	second.watch(false);
	first.reply(true);
	assert.equal(await single, true, "individual close is scoped to the named window");
});

test("preload issues an opaque one-use revocation per check and handles changes during a second save", async () => {
	const { ipcMain, checks, create } = fixture();
	const { contents, event } = create();
	const ipcRenderer = new EventEmitter(), messages = [], invalidations = [];
	ipcRenderer.send = (...args) => {
		messages.push(args);
		ipcMain.emit(args[0], event, ...args.slice(1));
	};
	contents.send = (channel, ticket) => ipcRenderer.emit(channel, {}, ticket);
	let bridge;
	runInNewContext(readFileSync(require.resolve("../electron/preload.cjs"), "utf8"), {
		process: { isMainFrame: true }, require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } } }),
	});
	const off = bridge.onPrepareClose(async invalidate => {
		invalidations.push(invalidate);
		return true;
	}, true);
	const first = await checks.prepareUpdate();
	assert.ok(first.current());
	first.release();
	const next = await checks.prepareUpdate();
	invalidations[0]();
	assert.ok(next.current());
	invalidations[1]("private draft"); invalidations[1]();
	assert.equal(next.current(), false);
	next.release();
	assert.deepEqual(messages, [
		["lh:close:watch", true], ["lh:close:result", 1, true],
		["lh:close:result", 2, true], ["lh:close:result", 2, false],
	]);
	let finish;
	const remove = bridge.onPrepareClose(() => new Promise(resolve => { finish = resolve; }));
	const pending = checks.prepareUpdate();
	invalidations[2]();
	finish(true);
	assert.equal(await pending, false);
	assert.deepEqual(messages.at(-1), ["lh:close:result", 3, false]);
	remove(); off();
	assert.equal(checks.prepare(), null);
});

test("preload replies with a boolean only, never forwarding a draft, exception or frame to the page", async () => {
	const ipcRenderer = new EventEmitter(), messages = [];
	ipcRenderer.send = (...args) => messages.push(args);
	let bridge;
	runInNewContext(readFileSync(require.resolve("../electron/preload.cjs"), "utf8"), {
		process: { isMainFrame: true }, require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } } }),
	});
	let result = { text: "private note" };
	const off = bridge.onPrepareClose(async (...args) => {
		assert.deepEqual(args, []);
		if (result instanceof Error) throw result;
		return result;
	});
	const ask = async n => { ipcRenderer.emit("lh:close:prepare", { sender: "not exposed" }, n); await tick(); };
	await ask(1);
	result = new Error("private error"); await ask(2);
	result = true; await ask(3);
	off();
	assert.deepEqual(messages, [
		["lh:close:watch", true], ["lh:close:result", 1, false], ["lh:close:result", 2, false],
		["lh:close:result", 3, true], ["lh:close:watch", false],
	]);
});
