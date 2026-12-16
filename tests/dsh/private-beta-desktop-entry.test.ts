import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFile, lstat, mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import type { FromApplication, FromHost, PrivateBetaDshDesktopEntry } from "../../src/core/contracts/dsh-classroom.ts";
import { tutorFixture } from "./upstream.ts";

const ownedChild = "--private-beta-entry-owner-fixture";
const peerMode = process.env.LH_DESKTOP_ENTRY_FIXTURE_PEER;
const channel = "lh:windows-private-beta-service";
const host = "127.0.0.1";
const refused = /Native DSH entry unavailable/u;
const alpha = "http://127.0.0.1:46541";
const beta = "http://127.0.0.1:46542";
// Synthetic packet data for the IPC parser tests below. No server at these addresses.
const entryOf = (origin: string): PrivateBetaDshDesktopEntry => ({ origin, entryUrl: origin + "/?token=" + "A".repeat(43) });

if (process.argv[2] === ownedChild) {
	await runOwnedChild();
} else if (peerMode) {
	runFixturePeer(peerMode);
} else {
	test("the dormant entry reads only the existing owned locked peer and preserves official bootstrap", {
		timeout: 35_000,
		skip: process.platform === "win32" && process.version !== "v26.15.0",
	}, async t => {
		const { env, home, requests, trackChild } = await tutorFixture(t, () => "The native entry must not call a model.");
		const root = join(home, "resources", "server");
		const standalone = join(root, "standalone");
		const runtime = join(root, "dsh");
		const node = join(runtime, process.platform === "win32" ? "node.exe" : "node");
		const profile = join(home, "LearnHarness DSH Beta");
		const data = join(profile, "data");
		const dshHome = join(data, "dsh", "home");
		for (const dir of [standalone, runtime, dshHome]) await mkdir(dir, { recursive: true });
		await writeFile(join(profile, ".learnharness-dsh-private-beta-v1"), "windows-private-dsh-beta-v1\n", { flag: "wx", mode: 0o600 });
		await copyFile(join(home, "cordis.patch.yml"), join(dshHome, "cordis.patch.yml"));
		const source = resolve(import.meta.dirname, "../../runtime/dsh");
		for (const file of DSH_RUNTIME_FILES) await copyFile(join(source, file), join(runtime, file));
		await symlink(join(source, "node_modules"), join(runtime, "node_modules"), process.platform === "win32" ? "junction" : "dir");
		await copyFile(process.execPath, node);
		// Only the standalone launcher/listener is synthetic. Use the real
		// owner rendezvous, application binding, packaged worker sources and
		// locked DSH listener/Token plugin, not a simulated HTTP response.
		const script = join(standalone, "server.js");
		await writeFile(script, `void import(${JSON.stringify(pathToFileURL(import.meta.filename).href)});`);
		const child = fork(script, [ownedChild], {
			cwd: standalone, execPath: node, execArgv: ["--import", new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href],
			env: {
				...env, LH_DSH_DEBUG: undefined, NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1",
				LH_DESKTOP_API_SECRET: "8c".repeat(32), HOSTNAME: host, LH_DATA_DIR: data, LH_AUTH_FILE: join(profile, "auth.json"),
				LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: node, DSH_HOME: dshHome, APPDATA: home, LOCALAPPDATA: home,
				TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../tsconfig.json"),
			},
			stdio: ["ignore", "ignore", "ignore", "ipc"], signal: t.signal, timeout: 25_000,
		});
		trackChild(child);
		let stage = "launch";
		let proven = false;
		let portOfFixture: number | undefined;
		child.on("message", (packet: { channel?: string; op?: string; entryFixture?: string; stage?: string; port?: number }) => {
			if (packet.channel === channel && packet.op === "hello" && Number.isInteger(portOfFixture)) child.send({
				channel, version: 1, op: "start", nonce: "3f".repeat(32), host, port: portOfFixture,
			});
			else if (packet.entryFixture === "listener") portOfFixture = packet.port;
			else if (packet.entryFixture === "checkpoint") stage = packet.stage ?? "unknown";
			else if (packet.entryFixture === "result") {
				stage = packet.stage ?? "unknown";
				proven = stage === "verified";
				if (proven && child.connected) child.disconnect();
				else if (!proven) child.kill();
			}
		});
		const [exit, signal] = await once(child, "exit", { signal: AbortSignal.timeout(28_000) });
		assert.equal(proven, true, "synthetic owner checkpoint: " + stage);
		assert.equal(signal, null);
		assert.equal(exit, 2, "real owner-loss handler terminates the standalone child");
		assert.equal(requests.length, 0);
	});

	test("ordinary worker keeps its original string entry and refuses the dormant private-beta operation", { timeout: 25_000 }, async t => {
		const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
		const { env, home, requests } = await tutorFixture(t, () => "Opening native DSH does not use a model.");
		const peer = startClassroom({
			entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, node: process.execPath,
			env: { ...env, LH_DSH_DEBUG: undefined },
		});
		try {
			await assert.rejects(peer.privateBetaDesktopEntry(new AbortController().signal), refused);
			const stable = await peer.desktopEntry();
			assert.equal(typeof stable === "string" && stable.startsWith("http://127.0.0.1:"), true);
			assert.equal(requests.length, 0);
		} finally {
			await peer.close();
		}
	});

	test("private child IPC correlates exact reply, scope, abort and disconnect", async t => {
		await t.test("ignore another request ID and normal tool events", async t => {
			const peer = await mockPeer(t, "ordered");
			const value = await peer.privateBetaDesktopEntry(new AbortController().signal);
			assert.equal(value.origin === alpha, true);
		});
		for (const mode of ["wrong-origin", "noncanonical-origin", "wrong-entry-root", "extra-field", "wrong-type", "peer-lost"]) {
			await t.test("fail closed for " + mode, async t => {
				const peer = await mockPeer(t, mode);
				await assert.rejects(peer.privateBetaDesktopEntry(new AbortController().signal), refused);
			});
		}
		await t.test("a silent peer expires without issuing a result", { timeout: 12_000 }, async t => {
			const peer = await mockPeer(t, "silent");
			await assert.rejects(peer.privateBetaDesktopEntry(new AbortController().signal), refused);
		});
		await t.test("cancel and drop a late reply rather than grant it to the next owner call", async t => {
			const peer = await mockPeer(t, "late");
			const controller = new AbortController();
			const first = peer.privateBetaDesktopEntry(controller.signal);
			const cancelled = assert.rejects(first, refused);
			await assert.rejects(peer.privateBetaDesktopEntry(new AbortController().signal), refused);
			controller.abort();
			await cancelled;
			const second = await peer.privateBetaDesktopEntry(new AbortController().signal);
			assert.equal(second.origin === beta, true);
			await assert.rejects(peer.privateBetaDesktopEntry(controller.signal), refused);
		});
	});
}

async function runOwnedChild() {
	let stage = "listener";
	const reach = (checkpoint: string) => {
		stage = checkpoint;
		process.send!({ entryFixture: "checkpoint", stage });
	};
	const http = createServer((_request, response) => { response.writeHead(404).end(); });
	try {
		await new Promise<void>(resolve => http.listen(0, host, resolve));
		const address = http.address();
		assert.ok(address && typeof address === "object");
		const port = address.port;
		const classroomOrigin = `http://${host}:${port}`;
		process.env.PORT = String(port);
		process.env.__NEXT_PRIVATE_ORIGIN = classroomOrigin;
		process.send!({ entryFixture: "listener", port });
		reach("import-runtime");
		const {
			readOwnedPrivateBetaDshDesktopEntry: read, readPrivateBetaDshDefault, shutdownDshRuntime,
		} = await import("../../src/server/dsh-runtime.ts");
		const signal = new AbortController().signal;
		reach("unowned");
		await assert.rejects(read(signal), refused);
		assert.equal("__lhDshRuntime" in globalThis, false);
		reach("admit-owner");
		const { registerOwnedPrivateBeta } = await import("../../src/server/private-dsh-beta-instrumentation.ts");
		await registerOwnedPrivateBeta();
		reach("cold");
		await assert.rejects(read(signal), refused);
		assert.equal("__lhDshRuntime" in globalThis, false);
		reach("reject-only-flag");
		const workspace = join(process.env.LH_DATA_DIR!, "dsh", "workspace");
		await assert.rejects(lstat(workspace), { code: "ENOENT" });
		// A real but ordinary QA owner cannot become the product owner
		// merely by setting its mode string. Reject before mkdir or fork.
		process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE = "product-v1";
		try { await assert.rejects(readPrivateBetaDshDefault(), /DSH profile selection unavailable/u); }
		finally { delete process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE; }
		assert.equal("__lhDshRuntime" in globalThis, false);
		await assert.rejects(lstat(workspace), { code: "ENOENT" });
		reach("start-existing-worker");
		await readPrivateBetaDshDefault(); // the existing independent path starts the one worker
		reach("issued");
		const pending = read(signal);
		await assert.rejects(read(signal), refused);
		const first = await pending;
		const next = await read(signal);
		assert.equal(first.origin !== classroomOrigin && first.origin === next.origin && first.entryUrl === next.entryUrl, true,
			"the pinned host returns a process-scoped launch credential");
		reach("official-bootstrap");
		const response = await fetch(first.entryUrl, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
		assert.equal(response.status, 303);
		assert.equal(response.headers.get("location") === "./", true);
		assert.equal(response.headers.get("referrer-policy") === "no-referrer", true);
		assert.equal(response.headers.getSetCookie().some(cookie => cookie.startsWith("dsh-auth-")), true);
		await response.body?.cancel();
		reach("caller-revoked");
		const owner = new AbortController();
		const cancelled = assert.rejects(read(owner.signal), refused);
		owner.abort();
		await cancelled;
		reach("listener-revoked");
		const noLongerReady = assert.rejects(read(signal), refused);
		process.env.LH_WINDOWS_PRIVATE_DSH_BETA = "0";
		await noLongerReady;
		process.env.LH_WINDOWS_PRIVATE_DSH_BETA = "1";
		assert.equal((await read(signal)).origin === first.origin, true);
		reach("worker-closed");
		const closing = assert.rejects(read(signal), refused);
		await shutdownDshRuntime();
		await closing;
		await assert.rejects(read(signal), refused);
		assert.equal("__lhDshRuntime" in globalThis, false);
		stage = "verified";
	} catch {
		// A failing assertion, exception, or SDK response might contain a
		// synthetic launch credential. Report only a fixed test checkpoint.
	} finally {
		http.close();
		if (process.connected) process.send!({ entryFixture: "result", stage });
	}
}

async function mockPeer(t: TestContext, mode: string) {
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const peer = startClassroom({
		entry: import.meta.filename, cwd: import.meta.dirname, node: process.execPath,
		env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, LH_DESKTOP_ENTRY_FIXTURE_PEER: mode },
	});
	t.after(() => peer.close());
	return peer;
}

function runFixturePeer(mode: string) {
	let held = 0;
	const send = (message: FromHost) => process.send!(message);
	const reply = (id: number, entry = entryOf(alpha)) => send({ id, type: "private-beta-desktop-entry", entry });
	process.on("message", ({ id, type }: FromApplication) => {
		if (type === "cancel-private-beta-desktop-entry" && held === id) {
			reply(id); // deliberately late; the pending slot must have been cleared
			return;
		}
		if (type !== "private-beta-desktop-entry") return;
		switch (mode) {
			case "ordered":
				send({ id, type: "abort" }); // an unrelated teaching call may use this number
				reply(id + 400, entryOf(beta)); // another request number does not resolve this one
				return reply(id);
			case "wrong-origin": return reply(id, { origin: alpha, entryUrl: entryOf(beta).entryUrl });
			case "noncanonical-origin": return reply(id, entryOf("http://127.0.0.1:046541"));
			case "wrong-entry-root": return reply(id, { origin: alpha, entryUrl: entryOf(alpha).entryUrl + "&extra=1" });
			case "extra-field": {
				const extra = { ...entryOf(alpha), label: "not part of the worker contract" };
				return reply(id, extra);
			}
			case "wrong-type": return send({ id, type: "desktop-entry", url: entryOf(alpha).entryUrl });
			case "late":
				if (held) return reply(id, entryOf(beta));
				held = id;
				return;
			case "peer-lost": return process.disconnect?.();
		}
	});
}
