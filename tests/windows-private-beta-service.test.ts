import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { awaitPrivateBetaServiceReceipt, startPrivateBetaOwnedService } = require("../electron/windows-private-beta.cjs");
const channel = "lh:windows-private-beta-service";
const host = "127.0.0.1";
const prefix = { channel, version: 1 };
const fakeCapability = "f9".repeat(32);
const fakeNonce = "57".repeat(32);
const refusal = "The private Windows DSH beta server has not been admitted.";
const rejected = /private Windows DSH beta service ownership was not verified/u;

async function freeFixturePort() {
	// Own this temporary loopback reservation; no request leaves the machine.
	const temporary = createServer();
	temporary.listen({ host, port: 0 });
	await once(temporary, "listening");
	const address = temporary.address();
	assert.ok(address && typeof address !== "string");
	await new Promise<void>((resolve, reject) => temporary.close(error => error ? reject(error) : resolve()));
	return address.port;
}

function sandbox(t: TestContext) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-win-beta-owned-fixture-"));
	const active: { child: ChildProcess; closed: Promise<[number | null, NodeJS.Signals | null]> }[] = [];
	t.after(async () => {
		// Reap only this fixture's processes before removing their binaries,
		// including Windows where an exited process can omit close after IPC.
		for (const { child, closed } of active) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await Promise.race([closed.catch(() => {}), delay(1000, undefined, { ref: false })]);
		}
		fs.rmSync(root, { recursive: true, force: true });
	});
	const standalone = path.join(root, "resources", "server", "standalone");
	const dsh = path.join(root, "resources", "server", "dsh");
	const node = path.join(dsh, process.platform === "win32" ? "node.exe" : "node");
	const profile = path.join(root, "isolated", "LearnHarness DSH Beta");
	const data = path.join(profile, "data");
	const marker = path.join(profile, ".learnharness-dsh-private-beta-v1");
	const evidence = path.join(root, "fixture-evidence.txt");
	function write(file: string, bytes: string | Buffer) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, bytes);
	}
	for (const name of ["instrumentation.ts", "config.ts", "src/server/private-dsh-beta-instrumentation.ts", "src/server/private-beta-native-entry-ipc.ts", "src/server/private-dsh-beta.ts", "src/server/private-dsh-beta-routes.ts"]) {
		write(path.join(standalone, name), fs.readFileSync(new URL(`../${name}`, import.meta.url)));
	}
	write(path.join(standalone, "package.json"), '{"type":"module","private":true}');
	write(path.join(dsh, "worker.ts"), "// A shape-only worker; never execute it.");
	write(path.join(dsh, "LICENSE-node"), "Synthetic fixture, not a distribution license.");
	fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
	if (process.platform !== "win32") fs.chmodSync(node, 0o700);
	fs.mkdirSync(data, { recursive: true });
	write(marker, "windows-private-dsh-beta-v1\n");

	// Only the original wire registration and cleanup shape are imitated.
	// No old engine, app handler, model service or DSH session is loaded.
	write(path.join(standalone, "src/server/dsh-runtime.ts"), `
		import { appendFileSync } from 'node:fs';
		await new Promise(resolve => setTimeout(resolve, 75));
		export function attachDshDesktop() {
			appendFileSync(process.env.FIXTURE_EVIDENCE, 'legacy-attached\\n');
			throw new Error('stable DSH opener is not a Beta receiver');
		}
		export const readOwnedPrivateBetaDshDesktopEntryLease = process.env.FIXTURE_NO_RECEIVER === '1'
			? undefined : async () => { throw new Error('no live DSH fixture'); };
		export async function shutdownDshRuntime() {
			appendFileSync(process.env.FIXTURE_EVIDENCE, 'shutdown\\n');
		}
	`);
	for (const name of ["remote-model-catalog", "plugins"]) write(path.join(standalone, "src/server", name + ".ts"), `
		import { appendFileSync } from 'node:fs';
		appendFileSync(process.env.FIXTURE_EVIDENCE, 'legacy-touched\\n');
		throw new Error('old initialization is not part of this test');
	`);
	const entry = path.join(standalone, "server.js");
	write(entry, `
		import { appendFileSync } from 'node:fs';
		import { createServer } from 'node:net';
		import { once } from 'node:events';
		import { register } from './instrumentation.ts';
		const socket = createServer(connection => connection.destroy());
		try {
			// Emulate only the locked Next ordering: bind loopback, confirm
			// the real endpoint, and then invoke the unchanged entry contract.
			socket.listen({ host: process.env.HOSTNAME, port: +process.env.PORT });
			await once(socket, 'listening');
			const endpoint = socket.address();
			if (process.env.FIXTURE_NO_ORIGIN !== '1')
				process.env.__NEXT_PRIVATE_ORIGIN = 'http://' + endpoint.address + ':' + endpoint.port;
			await register();
			appendFileSync(process.env.FIXTURE_EVIDENCE, 'register-returned\\n');
		} catch (error) {
			appendFileSync(process.env.FIXTURE_EVIDENCE, error.message + '\\n');
			socket.close();
			if (process.connected) process.disconnect();
			process.exitCode = 2;
		}
	`);
	function start(port: number, changes: Partial<NodeJS.ProcessEnv> = {}, entryPath = entry) {
		fs.rmSync(evidence, { force: true });
		const child = fork(entryPath, [], {
			execPath: node, execArgv: [], cwd: standalone, stdio: ["ignore", "ignore", "ignore", "ipc"],
			env: {
				NEXT_RUNTIME: "nodejs", LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1",
				HOSTNAME: host, PORT: String(port), LH_DSH_RUNTIME_DIR: dsh, LH_DSH_NODE: node, LH_DESKTOP_API_SECRET: fakeCapability,
				LH_DATA_DIR: data, LH_AUTH_FILE: path.join(profile, "auth.json"), FIXTURE_EVIDENCE: evidence,
				APPDATA: profile, LOCALAPPDATA: profile, HOME: profile, USERPROFILE: profile,
				TMPDIR: root, TMP: root, TEMP: root, WINDIR: process.env.WINDIR, SystemRoot: process.env.SystemRoot,
				...changes,
				NODE_ENV: changes.NODE_ENV ?? "production",
			},
		});
		const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
			child.once("exit", (code, signal) => resolve([code, signal]));
			child.once("close", (code, signal) => resolve([code, signal]));
			child.once("error", reject);
		});
		void closed.catch(() => {});
		active.push({ child, closed });
		const packets: unknown[] = [];
		child.on("message", packet => packets.push(packet));
		return { child, closed, packets };
	}
	async function observedText(needle: string) {
		for (let i = 0; i < 150; i += 1) {
			const result = fs.existsSync(evidence) ? fs.readFileSync(evidence, "utf8") : "";
			if (result.includes(needle)) return result;
			await delay(20);
		}
		assert.fail("Expected isolated process evidence did not arrive");
	}
	return { start, standalone, marker, profile, write, observedText };
}

test("the native launcher cannot be selected solely by an IPC-shaped environment or by app-shaped fixtures", async () => {
	const app = { isPackaged: true, getAppPath: () => assert.fail("never consult a false package's paths") };
	await assert.rejects(startPrivateBetaOwnedService(app, {
		port: 43123, desktopCapability: fakeCapability, lifetime: new AbortController().signal,
	}), rejected);
});

test("a real owned bundled Node child proves loopback startup separately from UI admission and stops with its owner", { timeout: 12_000 }, async t => {
	const f = sandbox(t);
	const port = await freeFixturePort();
	const { child, closed, packets } = f.start(port);
	const owner = new AbortController();
	const receipt = await awaitPrivateBetaServiceReceipt(child, port, owner.signal);
	assert.equal(receipt.isLive(), true);
	assert.equal(JSON.stringify(receipt), "{}");
	assert.deepEqual(await f.observedText("register-returned"), "register-returned\n");
	assert.deepEqual(packets[0], { ...prefix, op: "hello" });
	const result = packets[1];
	assert.ok(result && typeof result === "object" && "nonce" in result && typeof result.nonce === "string");
	assert.match(result.nonce, /^[a-f0-9]{64}$/u);
	assert.notEqual(result.nonce, fakeCapability);
	assert.deepEqual(result, { ...prefix, op: "owned-ready", nonce: result.nonce, host, port });
	assert.doesNotMatch(JSON.stringify(packets), new RegExp(fakeCapability));
	owner.abort();
	assert.equal(receipt.isLive(), false);
	assert.equal(await receipt.stop(), true);
	assert.deepEqual(await closed, [2, null]);
	assert.equal(await f.observedText("shutdown"), "register-returned\nshutdown\n");
});

test("without actual listener facts, a marked profile and a DSH receiver, no child receipt or legacy init slips through", { timeout: 12_000 }, async t => {
	const f = sandbox(t);
	for (const [extra, hasHello, evidence] of [
		[{ NODE_ENV: "production", FIXTURE_NO_ORIGIN: "1" }, false, refusal + "\n"],
		[{ NODE_ENV: "production", LH_DATA_DIR: f.profile }, false, refusal + "\n"],
		[{ NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_PROFILE: "product-v1" }, false, refusal + "\n"],
		[{ NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_PROFILE: "unknown" }, false, refusal + "\n"],
		[{ NODE_ENV: "production", FIXTURE_NO_RECEIVER: "1" }, true, refusal + "\n"],
	] as const) {
		const port = await freeFixturePort();
		const { child, closed, packets } = f.start(port, extra);
		await assert.rejects(awaitPrivateBetaServiceReceipt(child, port, new AbortController().signal), rejected);
		assert.deepEqual(await closed, [2, null]);
		assert.deepEqual(packets, hasHello ? [{ ...prefix, op: "hello" }] : []);
		assert.equal(await f.observedText(refusal), evidence);
	}
	f.write(f.marker, "not this beta profile\n");
	const port = await freeFixturePort();
	const { child, closed, packets } = f.start(port);
	await assert.rejects(awaitPrivateBetaServiceReceipt(child, port, new AbortController().signal), rejected);
	assert.deepEqual(await closed, [2, null]);
	assert.deepEqual(packets, []);
	assert.equal(await f.observedText(refusal), refusal + "\n");
});

test("wrong owner port, duplicate startup packets and closed IPC never arm the DSH listener", { timeout: 12_000 }, async t => {
	const f = sandbox(t);
	for (const mode of ["wrong-port", "duplicate", "closed"] as const) {
		const port = await freeFixturePort();
		const { child, packets, closed } = f.start(port);
		const [hello] = await once(child, "message");
		assert.deepEqual(hello, { ...prefix, op: "hello" });
		const admitted = { ...prefix, op: "start", nonce: fakeNonce, host, port };
		if (mode === "wrong-port") child.send({ ...admitted, port: port === 1025 ? 1026 : 1025 });
		if (mode === "duplicate") { child.send(admitted); child.send(admitted); }
		if (mode === "closed") child.disconnect();
		assert.deepEqual(await closed, [2, null]);
		assert.deepEqual(packets, [{ ...prefix, op: "hello" }]);
		assert.equal(await f.observedText(refusal), refusal + "\n");
	}
});

test("a false nonce from the actual child pipe revokes that child instead of accepting a fake ready", { timeout: 12_000 }, async t => {
	const f = sandbox(t);
	const incompatible = path.join(f.standalone, "not-real-service.mjs");
	f.write(incompatible, `
		process.on('message', packet => {
			process.send({ ...packet, op: 'owned-ready', nonce: '0'.repeat(64) });
		});
		process.once('disconnect', () => process.exit(2));
		process.send(${JSON.stringify({ ...prefix, op: "hello" })});
	`);
	const port = await freeFixturePort();
	const { child, closed } = f.start(port, { NODE_ENV: "production" }, incompatible);
	await assert.rejects(awaitPrivateBetaServiceReceipt(child, port, new AbortController().signal), rejected);
	assert.deepEqual(await closed, [2, null]);
});
