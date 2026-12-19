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

test("hiding an unfinished inline DSH launch closes its renderer without discarding a loaded view", async () => {
	const { createDshWindow } = require("../electron/dsh-window.cjs");
	const origin = "http://127.0.0.1:47001";
	const replacementOrigin = "http://127.0.0.1:47002";
	let entryOrigin = origin;
	let requestId = "";
	const server = Object.assign(new EventEmitter(), {
		send: ({ id }: { id: string }) => { requestId = id; },
	});
	const views: View[] = [];
	const attached = new Set<View>();
	const closeNotice: string[] = [];
	const makeParent = () => {
		let destroyed = false;
		const contents = Object.assign(new EventEmitter(), {
			getZoomFactor: () => 1,
			focus() {},
			send: (channel: string) => closeNotice.push(channel),
		});
		const parentEvents = new EventEmitter();
		return Object.assign(parentEvents, {
			isDestroyed: () => destroyed,
			getContentSize: () => [800, 600],
			get webContents() { return contents; },
			close() {
				destroyed = true;
				Object.defineProperty(parentEvents, "webContents", { get: () => {
					throw new Error("Object has been destroyed");
				} });
				parentEvents.emit("closed");
			},
			contentView: {
				addChildView: (view: View) => attached.add(view),
				removeChildView: (view: View) => attached.delete(view),
			},
		});
	};
	const parent = makeParent();
	class View {
		closed = false;
		loading = (() => {
			let resolve!: () => void;
			const promise = new Promise<void>(done => { resolve = done; });
			return { promise, resolve };
		})();
		webContents = Object.assign(new EventEmitter(), {
			isDestroyed: () => this.closed,
			close: () => {
				this.closed = true;
				this.webContents.emit("destroyed");
			},
			loadURL: (url: string) => {
				assert.equal(url, entryOrigin + "/");
				return this.loading.promise;
			},
			focus() {},
			setWindowOpenHandler() {},
		});
		constructor() { views.push(this); }
		setBounds() {}
	}
	const bridge = createDshWindow(server, {
		WebContentsView: View,
		session: { fromPartition: () => ({ fetch: async () => new Response("ok") }) },
	});
	const answer = () => server.emit("message", { channel: "lh:dsh", op: "entry", id: requestId, url: entryOrigin + "/" });

	try {
		const abandoned = bridge.openInline(parent, "course");
		answer();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(views.length, 1);
		bridge.hideInline(parent);
		assert.equal(await abandoned, false);
		assert.equal(views[0]!.closed, true);
		views[0]!.loading.resolve();
		assert.deepEqual(closeNotice, [], "intentional hide is not a runtime close");
		assert.equal(attached.size, 0);

		const retried = bridge.openInline(parent, "course");
		answer();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(views.length, 2);
		views[1]!.loading.resolve();
		assert.equal(await retried, true);
		assert.deepEqual([...attached], [views[1]]);
		bridge.hideInline(parent);
		assert.equal(attached.size, 0);
		assert.equal(views[1]!.closed, false, "normal hide preserves the loaded course");
		assert.equal(await bridge.openInline(parent, "course"), true);
		assert.deepEqual([...attached], [views[1]]);

		// The dedicated native runtime can restart on a new port while the
		// classroom host stays alive. This view is not the previously loaded one.
		entryOrigin = replacementOrigin;
		const replaced = bridge.openInline(parent, "other-course");
		answer();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(views.length, 3);
		assert.equal(views[1]!.closed, true);
		assert.equal(attached.size, 0);
		bridge.hideInline(parent);
		assert.equal(await replaced, false);
		assert.equal(views[2]!.closed, true);
		assert.deepEqual(closeNotice, []);

		const reopened = bridge.openInline(parent, "other-course");
		answer();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(views.length, 4);
		views[3]!.loading.resolve();
		assert.equal(await reopened, true);
		assert.deepEqual([...attached], [views[3]]);

		bridge.hideInline(parent);
		entryOrigin = origin;
		const pendingClose = bridge.openInline(parent, "another-course");
		answer();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(views.length, 5);
		const listeners = server.listenerCount("message");
		parent.close();
		assert.equal(views[4]!.closed, true);
		assert.equal(server.listenerCount("message"), listeners - 1);

		const newParent = makeParent();
		const onNewParent = bridge.openInline(newParent, "another-course");
		answer();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(views.length, 6);
		views[5]!.loading.resolve();
		assert.equal(await onNewParent, true);
		views[4]!.loading.resolve();
		assert.equal(await pendingClose, false);
		assert.deepEqual([...attached], [views[5]]);
	} finally {
		bridge.dispose();
	}
});
