import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { mainSource } from "./helpers/electron-main.ts";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainRequire = createRequire(mainFile);
const startup = mainRequire("./dsh-startup.cjs");
const buildId = "classroom-123\n";
const marker = createHash("sha256").update(buildId).digest("hex");
const files = ["standalone/server.js", "standalone/.next/BUILD_ID", "dsh/worker.ts", "dsh/node.exe"];

function fixture(t: TestContext) {
	const resources = mkdtempSync(join(tmpdir(), "lh-startup-"));
	t.after(() => rmSync(resources, { recursive: true, force: true, maxRetries: 3 }));
	const root = join(resources, "server");
	for (const name of files) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), name.endsWith("BUILD_ID") ? buildId : "fixture");
	}
	return { resources, root, mark: (value = marker) => writeFileSync(join(root, ".lh-ready"), value) };
}

test("DSH Release requires the exact build marker and non-empty classroom entry points", t => {
	const f = fixture(t);
	const check = () => startup.checkDshInstallation(f.root);
	const incomplete = { code: "LH_DSH_INCOMPLETE" };
	assert.throws(check, incomplete);
	for (const value of ["", "not a digest", "a".repeat(64)]) {
		f.mark(value);
		assert.throws(check, incomplete);
	}
	f.mark(marker.toUpperCase() + "\r\n");
	assert.doesNotThrow(check);
	for (const name of files) {
		const file = join(f.root, name);
		rmSync(file);
		assert.throws(check, incomplete);
		writeFileSync(file, "");
		assert.throws(check, incomplete);
		writeFileSync(file, name.endsWith("BUILD_ID") ? buildId : "fixture");
	}
	writeFileSync(join(f.root, "standalone/.next/BUILD_ID"), "replacement");
	assert.throws(check, incomplete);
});

async function endpoint(t: TestContext, respond = true) {
	const server = createServer((_req, res) => { if (respond) res.end("ok"); });
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return address.port;
}

test("startup probes are bounded, stop on quit and detach from a running classroom", async t => {
	const port = await endpoint(t, false);
	const url = "http://127.0.0.1:" + port;
	const app = new EventEmitter();
	const child = new EventEmitter();
	await assert.rejects(startup.waitForDshServer(app, child, url, { timeoutMs: 60 }), /did not respond/);
	const waiting = startup.waitForDshServer(app, child, url);
	app.emit("before-quit");
	assert.equal(await waiting, false);
	const healthy = await endpoint(t);
	assert.equal(await startup.waitForDshServer(app, child, "http://127.0.0.1:" + healthy), true);
	assert.equal(child.listenerCount("error"), 0);
	assert.equal(child.listenerCount("exit"), 0);
	assert.equal(app.listenerCount("before-quit"), 0);
});

test("a failed first page cannot count as a ready classroom", async t => {
	let calls = 0;
	let recover = true;
	const server = createServer((_req, res) => {
		res.statusCode = ++calls === 1 || !recover ? 500 : 200;
		res.end();
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const app = new EventEmitter(), child = new EventEmitter();
	const url = "http://127.0.0.1:" + address.port;
	assert.equal(await startup.waitForDshServer(app, child, url, { timeoutMs: 2500 }), true);
	assert.equal(calls, 2);
	recover = false;
	await assert.rejects(startup.waitForDshServer(app, child, url, { timeoutMs: 300 }), /did not respond/);
});

// Run the real shell's main() with the same VM boundary as desktop-dev-startup.
// The only child is an EventEmitter; HTTP is confined to a temporary loopback server.
async function boot(resourcesPath: string, port: number, mode: "ready" | "error" | "exit" | "timeout" | "cleanup" = "ready",
	name = "learnharness-dsh", packaged = true, lock = { held: false }) {
	const trace: string[] = [];
	let finish!: () => void;
	const completed = new Promise<void>(resolve => { finish = resolve; });
	const app = Object.assign(new EventEmitter(), {
		isPackaged: packaged, setAppUserModelId() {}, setName() {}, setPath() {}, getPath: () => resourcesPath,
		requestSingleInstanceLock() {
			if (lock.held) return false;
			lock.held = true;
			return true;
		},
		quit() { trace.push("quit"); finish(); },
		whenReady: async () => {},
		releaseSingleInstanceLock() { lock.held = false; trace.push("release"); },
		exit(code: number) { trace.push("exit " + code); finish(); },
	});
	class FakeWindow extends EventEmitter {
		webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send() {} });
		isDestroyed() { return false; }
		destroy() { this.emit("closed"); }
		async loadURL(url: string) {
			if (url.startsWith("data:")) return;
			trace.push("window");
			finish();
		}
	}
	const electron = {
		app, BrowserWindow: FakeWindow, nativeTheme: { themeSource: "system" },
		systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: false }) },
		dialog: { showErrorBox: (_title: string, message: string) => trace.push(message) },
		ipcMain: Object.assign(new EventEmitter(), { handle() {} }),
		Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
		session: { defaultSession: { webRequest: { onBeforeSendHeaders() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
	};
	const child = Object.assign(new EventEmitter(), {
		stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { trace.push("kill"); if (mode === "cleanup") throw new Error("Already stopped"); },
	});
	const context = {
		require(id: string) {
			if (id === "electron") return electron;
			if (id === "../package.json") return { name };
			if (id === "node:net") return { createServer: () => Object.assign(new EventEmitter(), {
				listen: (_port: number, _host: string, done: () => void) => done(),
				address: () => ({ port }), close: (done: () => void) => done(),
			}) };
			if (id === "node:child_process") return { spawn: () => {
				trace.push("spawn");
				if (mode === "exit") queueMicrotask(() => child.emit("exit", 1));
				if (mode === "error" || mode === "cleanup") queueMicrotask(() => child.emit("error", new Error("spawn failure")));
				return child;
			} };
			if (id === "./dsh-startup.cjs") return { ...startup, waitForDshServer: (owner: EventEmitter, process: EventEmitter, url: string) =>
				startup.waitForDshServer(owner, process, url, { timeoutMs: mode === "timeout" ? 60 : 3000 }) };
			if (id === "./dsh-window.cjs") return { createDshWindow: () => ({ dispose() {} }) };
			if (id === "./dsh-workspace.cjs") return { registerWorkspace() {} };
			if (id === "./chatgpt.cjs") return { fileStore() {}, createChatGPT: () => ({ close() {} }) };
			if (id === "./subscriptions.cjs") return { createSubscriptions: () => ({ close() {} }) };
			if (id === "./chatgpt-ipc.cjs") return { attachChatGPTChild() {} };
			if (id === "./subscription-ipc.cjs") return { attachSubscriptionChild() {} };
			if (id === "./dsh-windows-updates.cjs" || id === "./main-updater.cjs" || id === "electron-updater") throw new Error("offline");
			if (id === "./startup-messages.cjs") return { dismissalStore() {}, startMessages() {} };
			return mainRequire(id);
		},
		process: Object.assign(new EventEmitter(), { resourcesPath, platform: "win32", argv: [], env: {}, execPath: "fixture.exe" }),
		__dirname: dirname(mainFile), URL, AbortController, setTimeout() {}, console: { log() {} },
	};
	runInNewContext(mainSource, context, { filename: mainFile });
	await completed;
	return trace;
}

test("an interrupted install exits and releases the lock; starting again after completion opens a classroom", async t => {
	const f = fixture(t);
	const port = await endpoint(t);
	const lock = { held: false };
	const launch = () => boot(f.resources, port, "ready", "learnharness-dsh", true, lock);
	const failed = await launch();
	assert.equal(failed[0], "release");
	assert.match(failed[1]!, /等待安装结束.*重新安装/);
	assert.equal(failed.at(-1), "exit 1");
	assert.equal(lock.held, false);
	f.mark();
	assert.deepEqual(await launch(), ["spawn", "window"]);
	assert.equal(lock.held, true);
	rmSync(join(f.root, ".lh-ready"));
	assert.deepEqual(await launch(), ["quit"], "a duplicate launch cannot interrupt the running classroom");
	assert.equal(lock.held, true);
});

test("Windows Main, unpackaged builds and upstream never require the DSH installer marker", async t => {
	const f = fixture(t);
	const port = await endpoint(t);
	for (const [name, packaged] of [["learnharness-dsh-main", true], ["learnharness-dsh", false], ["learnharness", true]] as const) {
		assert.deepEqual(await boot(f.resources, port, "ready", name, packaged), ["spawn", "window"]);
	}
});

for (const mode of ["error", "exit", "timeout", "cleanup"] as const) {
	test("a classroom server " + mode + " during startup exits without leaving an invisible lock owner", async t => {
		const f = fixture(t);
		f.mark();
		const trace = await boot(f.resources, await endpoint(t, false), mode);
		assert.equal(trace[0], "spawn");
		assert.equal(trace.includes("window"), false);
		assert.equal(trace.includes("kill"), mode !== "exit");
		assert.equal(trace.at(-3), "release");
		assert.match(trace.at(-2)!, /课堂服务启动失败/);
		assert.equal(trace.at(-1), "exit 1");
	});
}
