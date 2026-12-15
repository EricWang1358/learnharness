import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const secret = "ab".repeat(32);
const port = 43187; // The synthetic service does not open any socket.
const ready = { channel: "lh:tauri-service", version: 1, op: "ready", host: "127.0.0.1", port };
const initialChild = [
	"const fs = require('node:fs');",
	"const path = require('node:path');",
	"fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });",
	"fs.writeFileSync(path.join(process.env.LH_DATA_DIR, 'pid'), String(process.pid));",
].join("\n");
const idle = "setInterval(() => {}, 1000);";
const options = { timeout: 10_000 };

async function bundle(t: TestContext, childSource: string) {
	const base = await mkdtemp(join(await realpath(tmpdir()), "learnharness-bridge-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "server");
	const profileDir = join(base, "profile");
	const bridge = join(root, "tauri-service-bridge.cjs");
	const standalone = join(root, "standalone");
	await mkdir(standalone, { recursive: true });
	await mkdir(profileDir);
	await mkdir(join(root, "dsh"));
	await writeFile(join(root, "dsh", "worker.ts"), "// Shape-only fixture; the bridge does not execute this.");
	await copyFile(new URL("../scripts/tauri-service-bridge.cjs", import.meta.url), bridge);
	await writeFile(join(standalone, "server.js"), initialChild + "\n" + childSource);
	return { base, root, standalone, profileDir, bridge, pidFile: join(profileDir, "data", "pid") };
}

type Bundle = Awaited<ReturnType<typeof bundle>>;

async function startedPid(fixture: Bundle) {
	for (let i = 0; i < 150; i++) {
		const value = await readFile(fixture.pidFile, "utf8").catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return "";
		});
		const pid = Number(value);
		if (Number.isInteger(pid) && pid > 0) return pid;
		await delay(20);
	}
	assert.fail("synthetic child never started");
}

function expectReaped(pid: number) {
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function launch(t: TestContext, fixture: Bundle, startupMs?: number) {
	const args = startupMs === undefined ? [fixture.bridge] : [
		"-e", "require(" + JSON.stringify(fixture.bridge) + ").runBridge({ startupMs: " + startupMs + ", terminateMs: 120 });",
	];
	const bridge = spawn(process.execPath, args, {
		cwd: fixture.base,
		env: {
			...process.env,
			HOSTNAME: "inherited.invalid", PORT: "4", LH_DESKTOP_API_SECRET: "not-this-launch",
			LH_DSH_RUNTIME_DIR: "inherited-runtime", LH_BRIDGE_FIXTURE_POISON: "not-forwarded",
		},
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const closed = once(bridge, "close");
	void closed.catch(() => {});
	let stdout = "";
	let stderr = "";
	bridge.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
	bridge.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
	bridge.stdin.on("error", () => {}); // Expected if the bridge rejects the frame and closes.
	const lines = createInterface({ input: bridge.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
	t.after(async () => {
		bridge.stdin.destroy();
		await Promise.race([closed.catch(() => {}), delay(2500, undefined, { ref: false })]);
		if (bridge.exitCode === null && bridge.signalCode === null) {
			bridge.kill();
			await closed.catch(() => {});
		}
	});
	return {
		pipe: bridge.stdin,
		start: { version: 1, op: "start", port, profileDir: fixture.profileDir, desktopApiSecret: secret },
		put(packet: unknown) { bridge.stdin.write(JSON.stringify(packet) + "\n"); },
		async next() {
			const item = await lines.next();
			assert.equal(item.done, false, "bridge ended before sending a status frame");
			return JSON.parse(item.value as string);
		},
		async exit(code: number) {
			const [actual, signal] = await closed;
			assert.equal(actual, code);
			assert.equal(signal, null);
			assert.ok(!stdout.includes(secret), "the bridge wrote the capability to stdout");
			assert.equal(stderr, "", "the bridge forwarded raw child diagnostics");
			assert.ok(!stdout.includes("raw child output"));
		},
	};
}

test("the exact child IPC receipt starts the fixed, authenticated desktop service", options, async t => {
	const fixture = await bundle(t, [
		"const assert = require('node:assert/strict');",
		"assert.equal(process.connected, true);",
		"assert.equal(process.cwd(), __dirname);",
		"assert.deepEqual(process.execArgv, []);",
		"assert.equal(process.argv.length, 2);",
		"assert.equal(process.env.NODE_ENV, 'production');",
		"assert.equal(process.env.LH_DESKTOP_SERVER, '1');",
		"assert.equal(process.env.LH_TAURI_SERVICE_BRIDGE, '1');",
		"assert.equal(process.env.HOSTNAME, '127.0.0.1');",
		"assert.equal(process.env.PORT, " + JSON.stringify(String(port)) + ");",
		"assert.equal(process.env.LH_DATA_DIR, path.resolve(__dirname, '../../profile/data'));",
		"assert.equal(process.env.LH_AUTH_FILE, path.resolve(__dirname, '../../profile/auth.json'));",
		"assert.equal(process.env.LH_DSH_RUNTIME_DIR, path.resolve(__dirname, '../dsh'));",
		"assert.equal(process.env.LH_DSH_NODE, process.execPath);",
		"assert.equal(process.env.LH_DESKTOP_API_SECRET, " + JSON.stringify(secret) + ");",
		"assert.equal(process.env.LH_BRIDGE_FIXTURE_POISON, undefined);",
		"console.log('raw child output', process.env.LH_DESKTOP_API_SECRET);",
		"console.error('raw child output', process.env.LH_DESKTOP_API_SECRET);",
		"process.send(" + JSON.stringify(ready) + ");",
		idle,
	].join("\n"));
	await mkdir(join(fixture.profileDir, "data"));
	await writeFile(join(fixture.profileDir, "auth.json"), "fixture-only");
	const control = launch(t, fixture);
	const frame = JSON.stringify(control.start).padEnd(8192, " ");
	control.pipe.write(frame.slice(0, 11));
	control.pipe.write(frame.slice(11) + "\n");
	assert.deepEqual(await control.next(), { version: 1, op: "ready", host: "127.0.0.1", port });
	const pid = await startedPid(fixture);
	control.put({ version: 1, op: "stop" });
	assert.deepEqual(await control.next(), { version: 1, op: "stopped" });
	await control.exit(0);
	expectReaped(pid);
	assert.equal(await readFile(join(fixture.profileDir, "auth.json"), "utf8"), "fixture-only");
});

test("invalid target fields, credentials, or excessive UTF-8 bytes never spawn a child", options, async t => {
	const fixture = await bundle(t, idle);
	for (const variant of ["target", "credential", "length", "utf8"]) {
		const control = launch(t, fixture);
		if (variant === "target") control.put({ ...control.start, entry: fixture.bridge });
		else if (variant === "credential") control.put({ ...control.start, desktopApiSecret: undefined });
		else if (variant === "length") control.pipe.write("é".repeat(4097));
		else control.pipe.write(Buffer.from([0xc3, 0x28, 0x0a]));
		assert.deepEqual(await control.next(), { version: 1, op: "error", code: "invalid_frame" });
		await control.exit(1);
	}
	await assert.rejects(readFile(fixture.pidFile), { code: "ENOENT" });
});

test("the bridge refuses redirected install resources", options, async t => {
	const fixture = await bundle(t, idle);
	const redirected = join(fixture.base, "different-server");
	await mkdir(redirected);
	await writeFile(join(redirected, "server.js"), initialChild + "\n" + idle);
	await rm(fixture.standalone, { recursive: true });
	await symlink(redirected, fixture.standalone, process.platform === "win32" ? "junction" : "dir");
	const control = launch(t, fixture);
	control.put(control.start);
	assert.deepEqual(await control.next(), { version: 1, op: "error", code: "invalid_layout" });
	await control.exit(1);
	await assert.rejects(readFile(fixture.pidFile), { code: "ENOENT" });
});

test("profile aliases, data redirects and non-private auth slots are refused without writes", options, async t => {
	for (const kind of ["missing", "profile-alias", "data-alias", "auth-directory", "auth-hardlink"]) {
		const fixture = await bundle(t, idle);
		const outside = join(fixture.base, "unrelated-profile");
		await mkdir(outside);
		const otherAuth = join(outside, "auth.json");
		await writeFile(otherAuth, "unrelated fixture");
		const junction = process.platform === "win32" ? "junction" : "dir";
		let profileDir = fixture.profileDir;
		if (kind === "missing") profileDir = join(fixture.base, "uncreated-profile");
		else if (kind === "profile-alias") {
			profileDir = join(fixture.base, "profile-alias");
			await symlink(outside, profileDir, junction);
		} else if (kind === "data-alias") await symlink(outside, join(profileDir, "data"), junction);
		else if (kind === "auth-directory") await mkdir(join(profileDir, "auth.json"));
		else await link(otherAuth, join(profileDir, "auth.json"));

		const control = launch(t, fixture);
		control.put({ ...control.start, profileDir });
		assert.deepEqual(await control.next(), { version: 1, op: "error", code: "invalid_layout" });
		await control.exit(1);
		await assert.rejects(readFile(join(outside, "pid")), { code: "ENOENT" });
		assert.equal(await readFile(otherAuth, "utf8"), "unrelated fixture");
	}
});

test("wrong readiness identity is not forwarded and the child is reaped", options, async t => {
	for (const mismatch of [{ host: "::1" }, { port: port + 1 }, { version: 2 }, { extra: secret }]) {
		const fixture = await bundle(t, "process.send(" + JSON.stringify({ ...ready, ...mismatch }) + ");\n" + idle);
		const control = launch(t, fixture);
		control.put(control.start);
		assert.deepEqual(await control.next(), { version: 1, op: "error", code: "readiness_mismatch" });
		await control.exit(1);
		expectReaped(await startedPid(fixture));
	}
});

test("stdin EOF cancels startup, and stop still reaps a ready service", options, async t => {
	for (const mode of ["eof", "stop"]) {
		const source = mode === "eof" ? idle : "process.send(" + JSON.stringify(ready) + ");\n" + idle;
		const fixture = await bundle(t, source);
		const control = launch(t, fixture);
		control.put(control.start);
		const pid = await startedPid(fixture);
		if (mode === "eof") control.pipe.end();
		else {
			assert.equal((await control.next()).op, "ready");
			control.put({ version: 1, op: "stop" });
		}
		assert.deepEqual(await control.next(), { version: 1, op: "stopped" });
		await control.exit(0);
		expectReaped(pid);
	}
});

test("stdout cannot spoof readiness; startup timeout terminates a non-cooperative child", options, async t => {
	const fixture = await bundle(t, [
		"process.on('SIGTERM', () => {});",
		"process.stdout.write(" + JSON.stringify(JSON.stringify(ready) + "\n") + ");",
		idle,
	].join("\n"));
	const control = launch(t, fixture, 2500);
	control.put(control.start);
	const pid = await startedPid(fixture);
	assert.deepEqual(await control.next(), { version: 1, op: "error", code: "startup_timeout" });
	await control.exit(1);
	expectReaped(pid);
});

test("unexpected child exit or IPC disconnect cannot report ready or leave a service", options, async t => {
	for (const command of ["process.exit(11);", "process.disconnect();\n" + idle]) {
		const fixture = await bundle(t, command);
		const control = launch(t, fixture);
		control.put(control.start);
		assert.deepEqual(await control.next(), { version: 1, op: "error", code: "service_lost" });
		await control.exit(1);
		expectReaped(await startedPid(fixture));
	}
});
