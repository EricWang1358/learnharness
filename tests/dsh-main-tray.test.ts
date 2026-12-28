import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const { installMainTray } = require("../electron/dsh-main-tray.cjs");
const icon = { isEmpty: () => false };
const icons = { tray: icon, open: icon, exit: icon };
type Answer = { response: number; checkboxChecked?: boolean };
type Options = { buttons: string[]; detail: string; checkboxChecked?: boolean; cancelId: number; signal: AbortSignal };
type Item = { label: string; icon?: typeof icon; click(): void };
type Handler = (event: unknown, value?: unknown) => unknown;
function fixture(t: TestContext, profile = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tray-"))) {
	const origin = "http://127.0.0.1:14512";
	const senderFrame = { url: origin + "/chat/new" };
	const sender = { mainFrame: senderFrame };
	const event = { sender, senderFrame };
	const calls: string[] = [], errors: string[] = [], prompts: Options[] = [], trays: Tray[] = [];
	const handlers = new Map<string, Handler>();
	const state = {
		waitingForSave: false,
		minimized: false, destroyed: false, quitting: false, badMenu: false,
		getColors(): { color: string; symbolColor: string } { throw Error("Theme unavailable"); },
		answer: async (): Promise<Answer> => ({ response: 2 }), getIcons: async () => icons,
	};
	const win = Object.assign(new EventEmitter(), {
		webContents: sender, isVisible: () => true, isDestroyed: () => state.destroyed, isMinimized: () => state.minimized,
		hide: () => calls.push("hide"), show: () => calls.push("show"), focus: () => calls.push("focus"), restore: () => calls.push("restore"),
	});
	function close() {
		let prevented = false;
		win.emit("close", { preventDefault: () => { prevented = true; } });
		return prevented;
	}
	const app = Object.assign(new EventEmitter(), {
		getName: () => "Main", getPath: (name: string) => { assert.equal(name, "userData"); return profile; },
		quit() {
			calls.push("quit");
			app.emit("before-quit", { defaultPrevented: state.waitingForSave });
			if (!state.waitingForSave && close()) calls.push("blocked");
		},
	});
	class Tray extends EventEmitter {
		menu: Item[] = [];
		destroyed = false;
		constructor() { super(); trays.push(this); }
		isDestroyed() { return this.destroyed; }
		setToolTip(title: string) { assert.equal(title, "Main"); }
		setContextMenu(menu: Item[]) { if (state.badMenu) throw Error(); this.menu = menu; calls.push("ready"); }
		destroy() { calls.push("destroy"); this.destroyed = true; }
	}
	const electron = {
		app, Tray, Menu: { buildFromTemplate: (items: Item[]) => items }, BrowserWindow: { fromWebContents: () => win },
		ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler), removeHandler: (name: string) => handlers.delete(name) },
		dialog: {
			showMessageBox(...args: Options[]) { prompts.push(args.at(-1)!); return state.answer(); },
			showErrorBox(_title: string, text: string) { errors.push(text); },
		},
	};
	const control = installMainTray({ electron, win, origin, getIcons: () => state.getIcons(), getColors: () => state.getColors(),
		isQuitting: () => state.quitting, hasCloseChecks: () => state.waitingForSave });
	t.after(() => { control.dispose(); fs.rmSync(profile, { recursive: true, force: true }); });
	return {
		app, win, event, calls, errors, prompts, state, control, handlers, close, trays, profile, file: path.join(profile, "main-close-behavior"),
		get: () => handlers.get("lh:main-close:get")!(event), set: (value: unknown) => handlers.get("lh:main-close:set")!(event, value),
	};
}

test("preload exposes only get/set with the exact opt-in argument", async () => {
	function bridge(argv: string[]) {
		const api: Record<string, { get(): Promise<unknown>; set(value: string): Promise<unknown> }> = {};
		runInNewContext(fs.readFileSync(require.resolve("../electron/preload.cjs"), "utf8"), {
			process: { argv }, require: () => ({
				contextBridge: { exposeInMainWorld: (_name: string, value: object) => Object.assign(api, value) },
				ipcRenderer: { on() {}, invoke: async (...args: unknown[]) => args },
			}),
		});
		return api.mainCloseBehavior;
	}
	assert.equal(bridge(["--lh-dsh-workspace", "--lh-dsh-release-updates"]), undefined);
	assert.equal(bridge(["--lh-dsh-main-tray=false"]), undefined);
	const api = bridge(["--lh-dsh-main-tray"])!;
	assert.deepEqual(Object.keys(api), ["get", "set"]);
	assert.deepEqual(await api.get(), ["lh:main-close:get"]);
	assert.deepEqual(await api.set("ask"), ["lh:main-close:set", "ask"]);
});

test("IPC restricts both handlers to this window, top frame, origin and enum; profile survives restart", t => {
	const f = fixture(t);
	for (const handler of f.handlers.values()) {
		assert.throws(() => handler({ ...f.event, sender: { ...f.event.sender } }, "exit"), /Untrusted/);
		assert.throws(() => handler({ ...f.event, senderFrame: { ...f.event.senderFrame } }, "exit"), /Untrusted/);
		const url = f.event.senderFrame.url;
		f.event.senderFrame.url = "https://example.org";
		assert.throws(() => handler(f.event, "exit"), /Untrusted/);
		f.event.senderFrame.url = url;
	}
	for (const bad of [null, {}, false, "hide", ["exit"]]) assert.throws(() => f.set(bad));
	assert.equal(f.get(), "ask");
	assert.deepEqual(fs.readdirSync(f.profile), []);
	f.set("exit");
	f.control.dispose();
	const next = fixture(t, f.profile);
	assert.equal(next.get(), "exit");
	next.set("ask");
	assert.equal(next.get(), "ask");
	for (const bad of ["exit!", "nope", "", "tray\n"]) {
		fs.writeFileSync(f.file, bad);
		assert.equal(next.get(), "ask");
	}
});

test("cancel ignores checkbox, reentrant closes show one prompt; explicit exit does not ask twice", async t => {
	const f = fixture(t);
	assert.equal(f.control.restore(), false);
	f.state.answer = async () => ({ response: 2, checkboxChecked: true });
	assert.ok(f.close()); assert.ok(f.close());
	assert.throws(() => f.set("exit"), /pending/);
	await tick();
	assert.equal(f.prompts.length, 1);
	assert.equal(f.prompts[0]!.cancelId, 2);
	assert.equal(f.prompts[0]!.checkboxChecked, false);
	assert.match(f.prompts[0]!.detail, /中断/);
	assert.deepEqual(fs.readdirSync(f.profile), []);
	f.state.answer = async () => ({ response: 0, checkboxChecked: true });
	f.close(); await tick();
	assert.equal(f.prompts.length, 2);
	assert.deepEqual(f.calls, ["quit"]);
	assert.equal(f.handlers.size, 0);
	assert.equal(fixture(t, f.profile).get(), "exit");
});

test("tray is ready before hide; click, Open and second instance restore the same window", async t => {
	const f = fixture(t);
	f.state.answer = async () => ({ response: 1, checkboxChecked: true });
	f.state.minimized = true;
	for (const route of ["click", "open", "second"]) {
		f.close(); f.close(); await tick();
		assert.equal(f.get(), "tray");
		assert.deepEqual(f.calls.splice(0), ["ready", "hide"]);
		const tray = f.trays.at(-1)!;
		assert.equal(tray.menu[0]!.icon, icons.open);
		assert.deepEqual(tray.menu[1], { type: "separator" });
		assert.equal(tray.menu[2]!.icon, icons.exit);
		if (route === "click") tray.emit("click");
		if (route === "open") tray.menu[0]!.click();
		if (route === "second") assert.ok(f.control.restore());
		tray.menu[2]!.click();
		assert.deepEqual(f.calls.splice(0), ["restore", "show", "focus", "destroy"]);
	}
	assert.equal(f.prompts.length, 1);
	f.set("ask"); f.close();
	assert.equal(f.prompts.length, 2);
});

for (const route of ["tray", "exit", "app menu"]) test(`${route}: warns once and can cancel or quit`, async t => {
	const f = fixture(t);
	if (route !== "app menu") f.set(route);
	if (route === "tray") { f.close(); await tick(); }
	const exit = route === "tray" ? f.trays[0]!.menu[2]!.click : route === "app menu" ? f.control.requestExit : f.close;
	f.state.answer = async () => ({ response: 1 });
	exit(); exit(); await tick();
	assert.equal(f.prompts.length, 1);
	assert.match(f.prompts[0]!.detail, /中断/);
	assert.deepEqual(f.prompts[0]!.buttons, ["彻底退出", "取消"]);
	assert.equal(f.calls.includes("quit"), false);
	f.state.answer = async () => ({ response: 0 });
	exit(); await tick(); f.control.dispose();
	assert.deepEqual(f.calls, route === "tray" ? ["ready", "hide", "destroy", "quit"] : ["quit"]);
});

test("a save check that cancels tray exit preserves the restore action", async t => {
	const f = fixture(t);
	f.state.waitingForSave = true;
	f.set("tray"); f.close(); await tick();
	f.state.answer = async () => ({ response: 0 });
	f.trays[0]!.menu[2]!.click(); await tick();
	assert.deepEqual(f.calls, ["ready", "hide", "quit"]);
	assert.equal(f.control.restore(), true);
	assert.deepEqual(f.calls.slice(-3), ["show", "focus", "destroy"]);
	assert.equal(f.get(), "tray");
});

test("read/write failure is explicit and retryable; failed remember never hides or exits", async t => {
	const f = fixture(t);
	fs.mkdirSync(f.file);
	assert.throws(f.get, /Cannot read/);
	assert.throws(() => f.set("tray"), /Cannot save/);
	for (const response of [0, 1]) {
		f.state.answer = async () => ({ response, checkboxChecked: true });
		f.close(); await tick();
		assert.match(f.prompts.at(-1)!.detail, /无法读取/);
		assert.match(f.errors.at(-1)!, /无法保存/);
	}
	assert.deepEqual(f.calls, ["ready", "destroy"]);
	assert.deepEqual(fs.readdirSync(f.profile), ["main-close-behavior"]);
	fs.rmdirSync(f.file);
	f.set("tray"); assert.equal(f.get(), "tray");
});

test("bad icon or menu never hides or remembers; tray creation retries", async t => {
	const f = fixture(t);
	f.state.answer = async () => ({ response: 1, checkboxChecked: true });
	f.state.getIcons = async () => ({ ...icons, tray: { isEmpty: () => true } });
	f.close(); await tick();
	f.state.getIcons = async () => icons;
	f.state.badMenu = true;
	f.close(); await tick();
	assert.equal(f.errors.length, 2);
	assert.equal(f.get(), "ask");
	assert.deepEqual(f.calls, ["destroy"]);
	f.state.badMenu = false; f.close(); await tick();
	assert.equal(f.get(), "tray");
});

test("second instance cancels in-flight icon without cancelling a later request", async t => {
	const f = fixture(t);
	f.set("tray");
	let finish!: (image: typeof icons) => void;
	f.state.getIcons = () => new Promise(resolve => { finish = resolve; });
	f.close(); assert.ok(f.control.restore());
	f.state.getIcons = async () => icons;
	f.close(); finish(icons); await tick();
	assert.deepEqual(f.calls, ["show", "focus", "ready", "hide"]);
});

for (const reason of ["before-quit", "session-end", "closed", "query-session-end"]) test(`${reason} bypasses prompt and cancels stale decisions`, async t => {
	const f = fixture(t);
	f.state.answer = async () => ({ response: 0, checkboxChecked: true });
	f.close();
	if (reason === "closed") f.state.destroyed = true;
	(reason === "before-quit" ? f.app : f.win).emit(reason);
	assert.equal(f.close(), false);
	assert.ok(f.prompts[0]!.signal.aborted);
	await tick();
	assert.deepEqual(f.calls, []);
	assert.deepEqual(fs.readdirSync(f.profile), []);
});

test("themed decision uses live colors, detaches from hidden parent, and restore aborts stale exit", async t => {
	const f = fixture(t);
	const requests: { parent: unknown; ask: boolean; colors: { color: string }; signal: AbortSignal }[] = [];
	let answer!: (value: Answer) => void;
	t.mock.method(require("../electron/dsh-close-prompt.cjs"), "showClosePrompt", (options: typeof requests[number]) => {
		requests.push(options);
		return new Promise<Answer>(resolve => { answer = resolve; });
	});
	let color = "#fff";
	f.state.getColors = () => ({ color, symbolColor: "#222" });
	f.close(); f.close();
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.parent, f.win);
	assert.equal(requests[0]!.ask, true);
	assert.equal(f.control.restore(), false); // Caller focuses the already-visible window.
	assert.ok(requests[0]!.signal.aborted);
	answer({ response: 0 }); await tick();
	f.close();
	answer({ response: 1, checkboxChecked: true }); await tick();
	assert.equal(f.get(), "tray");
	color = "#abc";
	f.trays[0]!.menu[2]!.click();
	assert.equal(requests[2]!.parent, undefined);
	assert.equal(requests[2]!.ask, false);
	assert.equal(requests[2]!.colors.color, color);
	assert.ok(f.control.restore());
	assert.ok(requests[2]!.signal.aborted);
	answer({ response: 0 }); await tick();
	assert.deepEqual(f.calls, ["ready", "hide", "show", "focus", "destroy"]);
	assert.equal(f.prompts.length, 0);
});
