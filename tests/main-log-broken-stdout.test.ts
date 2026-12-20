import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { mainSource } from "./helpers/electron-main.ts";

const mainRequire = createRequire(new URL("../electron/main.cjs", import.meta.url));
const brokenPipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

function fixture(onWrite?: () => void) {
	const stdout = new EventEmitter(), lines: string[] = [], mirrors: string[] = [];
	const runtime = Object.assign(new EventEmitter(), { argv: [], env: {}, platform: "win32", arch: "x64", execPath: "fixture.exe" });
	let reads = 0;
	Object.defineProperty(runtime, "stdout", { get() { reads++; return stdout; } });
	const context = {
		process: runtime,
		console: { log(line: string) { mirrors.push(line); onWrite?.(); } },
		require(id: string) {
			if (id === "electron") return { app: {
				setName() {}, getPath: () => "/fixture", requestSingleInstanceLock: () => false, quit() {},
			} };
			if (id === "node:fs") return { mkdirSync() {}, appendFileSync(_path: string, line: string) { lines.push(line); } };
			return mainRequire(id);
		},
	};
	runInNewContext(mainSource, context);
	const { log } = context as typeof context & { log: (line: string) => void };
	return { log, lines, mirrors, stdout, runtime, reads: () => reads };
}

test("async EPIPE disables the console mirror without recursion or lost file logs", async () => {
	const f = fixture();
	assert.equal(f.reads(), 0, "do not open stdout during app startup");
	f.log("first");
	// A broken pipe reports on a later tick. Simulate Node's uncaught
	// exception path if the stream has no listener, bounded to two errors.
	for (let i = 0; i < 2; i++) {
		await new Promise<void>(resolve => setImmediate(resolve));
		try { f.stdout.emit("error", brokenPipe()); }
		catch (err) { f.runtime.emit("uncaughtException", err); }
	}
	f.log("second");
	assert.equal(f.mirrors.length, 1);
	assert.equal(f.lines.length, 2);
	assert.match(f.lines[0]!, /first/);
	assert.match(f.lines[1]!, /second/);
	assert.equal(f.stdout.listenerCount("error"), 1);
});

test("synchronous stdout failure does not retry the closed pipe", () => {
	const f = fixture(() => { throw brokenPipe(); });
	f.log("first"); f.log("second");
	assert.equal(f.mirrors.length, 1);
	assert.equal(f.lines.length, 2);
});

test("unexpected stdout and unrelated uncaught errors remain diagnosable in main.log", () => {
	const f = fixture();
	f.log("first"); f.log("second");
	assert.equal(f.stdout.listenerCount("error"), 1);
	f.stdout.emit("error", Object.assign(new Error("full device"), { code: "ENOSPC" }));
	f.runtime.emit("uncaughtException", new Error("another failure"));
	f.log("still logging");
	assert.equal(f.mirrors.length, 2);
	assert.equal(f.lines.filter(line => line.includes("full device")).length, 1);
	assert.ok(f.lines.some(line => line.includes("uncaught:") && line.includes("another failure")));
	assert.match(f.lines.at(-1)!, /still logging/);
});
