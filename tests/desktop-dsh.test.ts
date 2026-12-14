import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

test("H40–H41, H43: desktop DSH uses one isolated window and retires it with the host", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { createDshWindow } = require("../electron/dsh-window.cjs");
	const origin = "http://127.0.0.1:47001";
	const server = Object.assign(new EventEmitter(), {
		connected: true, send: (message: { id: string }) => { sent.push(message.id); },
	});
	const sent: string[] = [];
	const windows: Window[] = [];
	const notices: string[] = [];
	const loaded: string[] = [];
	let stall = false;
	const external: string[] = [];
	let popup: (details: { url: string }) => { action: string };
	class Window extends EventEmitter {
		closed = false;
		focused = false;
		webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler(handler: typeof popup) { popup = handler; } });
		constructor(readonly options: { webPreferences: Record<string, unknown> }) {
			super();
			windows.push(this);
		}
		async loadURL(url: string) {
			loaded.push(url);
			if (stall) await new Promise(() => {});
		}
		isDestroyed() { return this.closed; }
		isMinimized() { return false; }
		focus() { this.focused = true; }
		show() {}
		destroy() { this.closed = true; this.emit("closed"); }
	}
	const partitions: string[] = [];
	const bridge = createDshWindow(server, {
		BrowserWindow: Window,
		openExternalLink: (url: string) => external.push(url),
		session: { fromPartition(name: string) {
			partitions.push(name);
			return { fetch: async () => new Response("ok") };
		} },
		dialog: { showErrorBox: (...args: string[]) => notices.push(...args) },
	});
	const open = bridge.open();
	const second = bridge.open();
	assert.equal(sent.length, 1);
	const answer = (url: string) => server.emit("message", { channel: "lh:dsh", op: "entry", id: sent.at(-1), url });
	answer(origin + "/?test=private");
	await Promise.all([open, second]);
	await bridge.open();
	assert.equal(sent.length, 1);
	assert.equal(windows.length, 1);
	assert.deepEqual(loaded, [origin + "/"]);
	const win = windows[0]!;
	assert.ok(win.focused);
	assert.ok(!partitions[0]!.startsWith("persist:"));
	const prefs = win.options.webPreferences;
	assert.ok(prefs.session && prefs.sandbox && prefs.contextIsolation);
	assert.equal(prefs.nodeIntegration, false);
	assert.equal(prefs.preload, undefined);
	let blocked = false;
	win.webContents.emit("will-navigate", { preventDefault: () => { blocked = true; } }, "https://other.invalid");
	assert.ok(blocked);
	for (const url of [origin + "/?test=private", "file:///bad", "https://docs.invalid/"]) {
		assert.equal(popup!({ url }).action, "deny");
	}
	assert.deepEqual(external, ["https://docs.invalid/"]);
	win.destroy();
	const reopen = bridge.open();
	answer(origin + "/?test=private");
	await reopen;
	assert.equal(windows[1]!.options.webPreferences.session, prefs.session);
	server.emit("message", { channel: "lh:dsh", op: "closed" });
	assert.ok(windows[1]!.closed);
	const invalid = bridge.open();
	answer("https://other.invalid/?test=private");
	await invalid;
	assert.equal(windows.length, 2);
	assert.ok(notices.length && !notices.join("").includes("private"));
	stall = true;
	const slow = bridge.open();
	answer(origin + "/?test=private");
	await new Promise(resolve => setImmediate(resolve));
	assert.notEqual(windows[2]!.options.webPreferences.session, prefs.session);
	t.mock.timers.tick(45_000);
	await slow;
	assert.ok(windows[2]!.closed);
	stall = false;
	const retry = bridge.open();
	answer(origin + "/?test=private");
	await retry;
	assert.equal(windows.length, 4);
	server.emit("disconnect");
	assert.ok(windows[3]!.closed);
	assert.equal(server.listenerCount("message"), 0);
});
