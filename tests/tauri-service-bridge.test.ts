import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, link, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const secret = "ab".repeat(32);
const launchToken = Buffer.alloc(32, 0xbd).toString("base64url"); // Synthetic; never contact a service.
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

async function waitForFile(file: string, accept = (text: string) => text.length > 0) {
	for (let i = 0; i < 150; i++) {
		const content = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return "";
		});
		if (accept(content)) return;
		await delay(20);
	}
	assert.fail("synthetic process did not produce its test receipt");
}

function expectReaped(pid: number) {
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function fixtureEnvironment(fixture: Bundle): NodeJS.ProcessEnv {
	// The fixture never forwards provider keys, app settings, or Node preload
	// options inherited by the test runner.
	return {
		NODE_ENV: "test",
		PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
		HOME: fixture.base, USERPROFILE: fixture.base, APPDATA: fixture.base, LOCALAPPDATA: fixture.base,
		TMP: fixture.base, TEMP: fixture.base, TMPDIR: fixture.base,
	};
}

function launch(t: TestContext, fixture: Bundle, startupMs?: number, dshOpenMs?: number) {
	const args = startupMs === undefined && dshOpenMs === undefined ? [fixture.bridge] : [
		"-e", "require(" + JSON.stringify(fixture.bridge) + ").runBridge(" +
			JSON.stringify({ startupMs, dshOpenMs, terminateMs: 120 }) + ");",
	];
	const bridge = spawn(process.execPath, args, {
		cwd: fixture.base,
		env: {
			...fixtureEnvironment(fixture),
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
		async exit(code: number, offers = 0) {
			const [actual, signal] = await closed;
			assert.equal(actual, code);
			assert.equal(signal, null);
			assert.ok(!stdout.includes(secret), "the bridge wrote the capability to stdout");
			assert.equal(stderr, "", "the bridge forwarded raw child diagnostics");
			assert.ok(!stdout.includes("raw child output"));
			assert.ok(!stdout.includes("?token="), "the bridge forwarded a credential-bearing URL");
			const entries = stdout.trimEnd().split("\n").filter(line => line.includes(launchToken));
			assert.equal(entries.length, offers, "launch capability escaped its expected private frame count");
			for (const line of entries) {
				const entry = JSON.parse(line);
				assert.equal(entry.op, "dsh-entry");
				assert.equal(entry.launchToken, launchToken);
			}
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


const dshPort = port + 1;
const entryUrl = "http://127.0.0.1:" + dshPort + "/?token=" + launchToken;
const requestId = (i: number) => i.toString(16).padStart(32, "0");
const dshOpen = (id: string) => ({ version: 1, op: "dsh-open", id });
const dshError = (id: string, code: string) => ({ version: 1, op: "dsh-error", id, code });
const dshOffer = (id: string) => ({ version: 1, op: "dsh-entry", id, port: dshPort, launchToken });

function entryFixture(behavior: string, beforeReady = "") {
	return [
		"const entryUrl = " + JSON.stringify(entryUrl) + ";",
		"const reply = (id, url) => process.send({channel:'lh:dsh', op:'entry', id, url});",
		"const closed = () => process.send({channel:'lh:dsh', op:'closed'});",
		beforeReady,
		"process.send(" + JSON.stringify(ready) + ");",
		behavior,
		idle,
	].join("\n");
}

async function startEntry(control: ReturnType<typeof launch>) {
	control.put(control.start);
	assert.deepEqual(await control.next(), { version: 1, op: "ready", host: "127.0.0.1", port });
}

async function stopEntry(control: ReturnType<typeof launch>, offers = 0) {
	control.put({ version: 1, op: "stop" });
	assert.deepEqual(await control.next(), { version: 1, op: "stopped" });
	await control.exit(0, offers);
}

test("the private native launch is opt-in and a matched reply alone supplies the capability", options, async t => {
	const id = requestId(1);
	const badId = requestId(45);
	// Send the unsolicited pair before ready on the same IPC channel. Once
	// ready reaches the parent, a real open with the same id can race it.
	const unsolicited = "reply(" + JSON.stringify(id) + ", entryUrl); closed();";
	const fixture = await bundle(t, entryFixture([
		"console.log('raw child output', entryUrl);",
		"console.error('raw child output', entryUrl);",
		"process.on('message', packet => {",
		"  if (packet.channel !== 'lh:dsh' || packet.op !== 'open') return;",
		"  reply(" + JSON.stringify(badId) + ", entryUrl);",
		"  reply(packet.id, entryUrl);",
		"  reply(packet.id, entryUrl);",
		"});",
	].join("\n"), unsolicited));
	const control = launch(t, fixture);
	control.put(dshOpen(id));
	assert.deepEqual(await control.next(), dshError(id, "not_ready"));
	await startEntry(control);
	control.put(dshOpen(id));
	assert.deepEqual(await control.next(), dshOffer(id));
	await stopEntry(control, 1);
	expectReaped(await startedPid(fixture));
});

test("without a native opener, a host's unsolicited entry and closure never reach the pipe", options, async t => {
	const fixture = await bundle(t, entryFixture("reply('unsolicited', entryUrl); closed();"));
	const control = launch(t, fixture);
	await startEntry(control);
	await stopEntry(control);
	expectReaped(await startedPid(fixture));
});

test("malformed dsh-open frames cannot reach Node IPC or reflect their values", options, async t => {
	const id = requestId(1);
	const fixture = await bundle(t, idle);
	for (const packet of [
		{ ...dshOpen(id), version: 2 },
		dshOpen(id + "\n"),
		dshOpen("A".repeat(32)),
		{ ...dshOpen(id), url: entryUrl },
	]) {
		const control = launch(t, fixture);
		control.put(packet);
		assert.deepEqual(await control.next(), { version: 1, op: "error", code: "invalid_frame" });
		await control.exit(1);
	}
	await assert.rejects(readFile(fixture.pidFile), { code: "ENOENT" });
});

test("only the pinned root query and canonical loopback authority can be handed off", options, async t => {
	const root = "http://127.0.0.1:" + dshPort + "/";
	const invalid = [
		entryUrl.replace("http:", "https:"),
		entryUrl.replace("127.0.0.1", "localhost"),
		entryUrl.replace("127.0.0.1", "[::1]"),
		entryUrl.replace("127.0.0.1", "user@127.0.0.1"),
		entryUrl.replace(":" + dshPort, ":" + port),
		entryUrl.replace(":" + dshPort, ":0" + dshPort),
		entryUrl.replace(":" + dshPort, ":65536"),
		entryUrl.replace(":" + dshPort, ":80"),
		entryUrl.replace(":" + dshPort, ""),
		entryUrl.replace("/?", "/path?"),
		entryUrl + "#",
		entryUrl + "\n",
		entryUrl + "&token=" + launchToken,
		entryUrl + "&next=/",
		root,
		root + "?token=" + launchToken.slice(0, -1) + "B",
		root + "?token=" + "A".repeat(9000),
	];
	const fixture = await bundle(t, entryFixture([
		"const invalid = " + JSON.stringify(invalid) + ";",
		"let attempted = 0;",
		"process.on('message', packet => reply(packet.id, invalid[attempted++]));",
	].join("\n")));
	const control = launch(t, fixture);
	await startEntry(control);
	for (let i = 0; i < invalid.length; i++) {
		const id = requestId(i + 1);
		control.put(dshOpen(id));
		assert.deepEqual(await control.next(), dshError(id, "invalid_entry"));
	}
	const missing = requestId(invalid.length + 1);
	control.put(dshOpen(missing));
	assert.deepEqual(await control.next(), dshError(missing, "unavailable"));
	await stopEntry(control);
});

test("duplicate opens coalesce once, concurrent new IDs are busy, and accepted IDs cannot be reused", options, async t => {
	const id = requestId(1);
	const busy = requestId(2);
	const fixture = await bundle(t, entryFixture([
		"let opens = 0;",
		"process.on('message', packet => {",
		"  fs.writeFileSync(path.join(process.env.LH_DATA_DIR, 'opens'), String(++opens));",
		"  if (opens !== 1) process.exit(12);",
		"  const wait = setInterval(() => {",
		"    if (!fs.existsSync(path.join(process.env.LH_DATA_DIR, 'release'))) return;",
		"    clearInterval(wait); reply(packet.id, entryUrl);",
		"  }, 10);",
		"});",
	].join("\n")));
	const control = launch(t, fixture);
	await startEntry(control);
	for (const request of [dshOpen(id), dshOpen(id), dshOpen(busy)]) control.put(request);
	assert.deepEqual(await control.next(), dshError(busy, "busy"));
	await writeFile(join(fixture.profileDir, "data", "release"), "");
	assert.deepEqual(await control.next(), dshOffer(id));
	control.put(dshOpen(id));
	assert.deepEqual(await control.next(), dshError(id, "duplicate"));
	await stopEntry(control, 1);
	assert.equal(await readFile(join(fixture.profileDir, "data", "opens"), "utf8"), "1");
});

test("a timed-out open stays quarantined, discards the late token and reopens after actual host closure", options, async t => {
	const first = requestId(1);
	const late = requestId(2);
	const next = requestId(3);
	const fixture = await bundle(t, entryFixture([
		"process.on('message', packet => {",
		"  if (packet.id !== " + JSON.stringify(late) + ") return reply(packet.id, entryUrl);",
		"  const wait = setInterval(() => {",
		"    if (!fs.existsSync(path.join(process.env.LH_DATA_DIR, 'release'))) return;",
		"    clearInterval(wait); reply(packet.id, entryUrl); closed();",
		"  }, 10);",
		"});",
	].join("\n")));
	const control = launch(t, fixture, undefined, 1200);
	await startEntry(control);
	control.put(dshOpen(first));
	assert.deepEqual(await control.next(), dshOffer(first));
	control.put(dshOpen(late));
	assert.deepEqual(await control.next(), dshError(late, "timeout"));
	control.put(dshOpen(next));
	assert.deepEqual(await control.next(), dshError(next, "busy"));
	await writeFile(join(fixture.profileDir, "data", "release"), "");
	assert.deepEqual(await control.next(), { version: 1, op: "dsh-closed", id: first });
	control.put(dshOpen(next));
	assert.deepEqual(await control.next(), dshOffer(next));
	await stopEntry(control, 2);
});

test("host closure retires a pending entry, with no closed notice before the first handoff", options, async t => {
	const first = requestId(1);
	const next = requestId(2);
	const fixture = await bundle(t, entryFixture([
		"process.on('message', packet => {",
		"  if (packet.id === " + JSON.stringify(first) + ") { closed(); reply(packet.id, entryUrl); }",
		"  else reply(packet.id, entryUrl);",
		"});",
	].join("\n")));
	const control = launch(t, fixture);
	await startEntry(control);
	control.put(dshOpen(first));
	assert.deepEqual(await control.next(), dshError(first, "closed"));
	control.put(dshOpen(next));
	assert.deepEqual(await control.next(), dshOffer(next));
	await stopEntry(control, 1);
});

test("STOP or EOF disarms an outstanding request before its child can hand off", options, async t => {
	for (const mode of ["stop", "eof"]) {
		const id = requestId(1);
		const fixture = await bundle(t, entryFixture([
			"let pending;",
			"process.on('message', packet => {",
			"  pending = packet.id;",
			"  fs.writeFileSync(path.join(process.env.LH_DATA_DIR, 'opened'), 'yes');",
			"});",
			"process.on('SIGTERM', () => { if (pending) reply(pending, entryUrl); setTimeout(() => process.exit(0), 20); });",
		].join("\n")));
		const control = launch(t, fixture);
		await startEntry(control);
		control.put(dshOpen(id));
		await waitForFile(join(fixture.profileDir, "data", "opened"));
		const pid = await startedPid(fixture);
		if (mode === "eof") control.pipe.end();
		else control.put({ version: 1, op: "stop" });
		assert.deepEqual(await control.next(), { version: 1, op: "stopped" });
		await control.exit(0);
		expectReaped(pid);
	}
});

test("a redirected regular status file can never receive the launch capability", options, async t => {
	const fixture = await bundle(t, entryFixture("process.on('message', packet => reply(packet.id, entryUrl));"));
	const filename = join(fixture.base, "fixture-status.log");
	const target = await open(filename, "w");
	const bridge = spawn(process.execPath, [fixture.bridge], {
		cwd: fixture.base, env: fixtureEnvironment(fixture),
		stdio: ["pipe", target.fd, "ignore"],
		windowsHide: true,
	});
	const closed = once(bridge, "close");
	await target.close();
	const input = bridge.stdin;
	assert.ok(input);
	t.after(async () => {
		input.destroy();
		await closed.catch(() => {});
	});
	const send = (value: unknown) => input.write(JSON.stringify(value) + "\n");
	send({ version: 1, op: "start", port, profileDir: fixture.profileDir, desktopApiSecret: secret });
	await waitForFile(filename, text => text.includes('"op":"ready"'));
	const id = requestId(1);
	send(dshOpen(id));
	await waitForFile(filename, text => text.includes('"code":"unavailable"'));
	send({ version: 1, op: "stop" });
	assert.deepEqual(await closed, [0, null]);
	const text = await readFile(filename, "utf8");
	assert.ok(!text.includes(launchToken) && !text.includes(secret));
	assert.equal(text.trimEnd().split("\n").length, 3);
});


test("an answered quarantine drains even without a DSH host close notice", options, async t => {
	const late = requestId(1);
	const retry = requestId(2);
	const fixture = await bundle(t, entryFixture([
		"process.on('message', packet => {",
		"  if (packet.id !== " + JSON.stringify(late) + ") return reply(packet.id, entryUrl);",
		"  const timer = setInterval(() => {",
		"    if (!fs.existsSync(path.join(process.env.LH_DATA_DIR, 'release'))) return;",
		"    clearInterval(timer); reply(packet.id, entryUrl);",
		"  }, 10);",
		"});",
	].join("\n")));
	const control = launch(t, fixture, undefined, 1200);
	await startEntry(control);
	control.put(dshOpen(late));
	assert.deepEqual(await control.next(), dshError(late, "timeout"));
	await writeFile(join(fixture.profileDir, "data", "release"), "");
	let success = false;
	for (let i = 0; i < 100; i++) {
		control.put(dshOpen(retry));
		const response = await control.next();
		if (response.op === "dsh-entry") {
			assert.deepEqual(response, dshOffer(retry));
			success = true;
			break;
		}
		assert.deepEqual(response, dshError(retry, "busy"));
		await delay(10);
	}
	assert.ok(success, "a host reply did not retire its quarantined ID");
	await stopEntry(control, 1);
});

test("the lifetime ID budget refuses new opens rather than allowing stale IDs to be reused", options, async t => {
	const fixture = await bundle(t, entryFixture("process.on('message', packet => reply(packet.id, entryUrl));"));
	const control = launch(t, fixture);
	await startEntry(control);
	for (let i = 0; i < 256; i++) {
		const id = requestId(i);
		control.put(dshOpen(id));
		assert.deepEqual(await control.next(), dshOffer(id));
	}
	control.put(dshOpen(requestId(256)));
	assert.deepEqual(await control.next(), dshError(requestId(256), "quota"));
	control.put(dshOpen(requestId(0)));
	assert.deepEqual(await control.next(), dshError(requestId(0), "duplicate"));
	await stopEntry(control, 256);
});
