import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import { createPrivateBetaNativeEntryIpc } from "../../src/server/private-beta-native-entry-ipc.ts";
import { tutorFixture } from "./upstream.ts";

const fixtureMode = "--owned-native-entry-fixture";
const productParentFixture = "--exercise-product-parent";
const service = "lh:windows-private-beta-service";
const channel = "lh:dsh";
const host = "127.0.0.1";
const requestOp = "private-beta-entry-request";
const abortOp = "private-beta-entry-abort";
const resultOp = "private-beta-entry-result";
const revokedOp = "private-beta-entry-revoked";
const makeId = () => randomBytes(32).toString("hex");
const envelope = (nonce: string, id: string, op: string) => ({ channel, version: 1, op, nonce, id });

type Packet = Record<string, unknown>;
type BrokerReceipt = {
	isLive(): boolean;
	requestDshEntry(signal: AbortSignal, isCurrent: () => boolean): Promise<{
		origin: string;
		signal: AbortSignal;
		isLive(): boolean;
		takeEntryUrl(): string;
		release(): void;
	}>;
	stop(): Promise<boolean>;
};

if (process.argv[2] === fixtureMode) {
	await bootFixture();
} else {
	test("operation IDs are single-use per owned service, with one held worker lease", async t => {
		const nonce = makeId();
		const replies: Packet[] = [];
		const requests: AbortSignal[] = [];
		const fakeEntry = { origin: "http://127.0.0.1:46271", entryUrl: "synthetic only" };
		type Pending = { entry: typeof fakeEntry; peerLost: AbortSignal };
		let resolve!: (value: Pending) => void;
		const peer = new AbortController();
		const ipc = createPrivateBetaNativeEntryIpc({
			nonce, live: () => true,
			send: value => { replies.push(value); },
			read(signal) {
				requests.push(signal);
				return new Promise(accept => { resolve = accept; });
			},
		});
		t.after(ipc.dispose);

		const first = makeId(), occupied = makeId(), next = makeId();
		ipc.accept({ ...envelope(nonce, first, requestOp), callerSuppliedURL: false });
		ipc.accept(envelope(makeId(), first, requestOp));
		ipc.accept(envelope(nonce, first, "open"));
		assert.equal(requests.length, 0);
		ipc.accept(envelope(nonce, first, requestOp));
		ipc.accept(envelope(nonce, first, requestOp));
		ipc.accept(envelope(nonce, occupied, requestOp));
		ipc.accept(envelope(nonce, occupied, abortOp));
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.aborted, false);
		assert.deepEqual(replies.splice(0), [envelope(nonce, occupied, resultOp)]);

		ipc.accept(envelope(nonce, first, abortOp));
		assert.equal(requests[0]?.aborted, true);
		resolve({ entry: fakeEntry, peerLost: peer.signal });
		await turn();
		assert.equal(replies.length, 0, "abort leaves no response even if the worker answered late");
		ipc.accept(envelope(nonce, first, requestOp));
		ipc.accept(envelope(nonce, occupied, requestOp));
		assert.equal(requests.length, 1, "previous busy and aborted IDs are both consumed");

		ipc.accept(envelope(nonce, next, requestOp));
		resolve({ entry: fakeEntry, peerLost: peer.signal });
		await turn();
		assert.deepEqual(replies.splice(0), [{ ...envelope(nonce, next, resultOp), entry: fakeEntry }]);
		peer.abort();
		assert.deepEqual(replies.splice(0), [envelope(nonce, next, revokedOp)]);
		ipc.accept(envelope(nonce, next, abortOp));
		assert.equal(replies.length, 0);
	});

	test("absolute deadline and peer/owner loss deny stale entries before publication", async t => {
		let now = 100;
		let owned = true, stallAdmission = false, starts = 0;
		t.mock.method(performance, "now", () => now);
		const nonce = makeId();
		const peer = new AbortController(), gone = new AbortController();
		gone.abort();
		const entry = { origin: "http://127.0.0.1:46371", entryUrl: "synthetic only" };
		const replies: Packet[] = [];
		let resolve!: (value: { entry: typeof entry; peerLost: AbortSignal }) => void;
		let attempt: AbortSignal | undefined;
		const ipc = createPrivateBetaNativeEntryIpc({
			nonce, live: () => {
				if (stallAdmission) now += 8_001;
				return owned;
			},
			send: value => { replies.push(value); },
			read(signal) {
				starts++;
				attempt = signal;
				return new Promise(accept => { resolve = accept; });
			},
		});
		t.after(ipc.dispose);
		const beforeRead = makeId(), expired = makeId(), disconnected = makeId(), drifted = makeId();
		stallAdmission = true;
		ipc.accept(envelope(nonce, beforeRead, requestOp));
		stallAdmission = false;
		assert.equal(starts, 0, "the first owned-listener read is part of the absolute budget");
		assert.deepEqual(replies.splice(0), [envelope(nonce, beforeRead, resultOp)]);
		ipc.accept(envelope(nonce, expired, requestOp));
		now += 8_001;
		resolve({ entry, peerLost: peer.signal });
		await turn();
		assert.deepEqual(replies.splice(0), [envelope(nonce, expired, resultOp)]);
		assert.equal(attempt?.aborted, true);
		ipc.accept(envelope(nonce, disconnected, requestOp));
		resolve({ entry, peerLost: gone.signal });
		await turn();
		assert.deepEqual(replies.splice(0), [envelope(nonce, disconnected, resultOp)]);
		ipc.accept(envelope(nonce, drifted, requestOp));
		owned = false;
		resolve({ entry, peerLost: peer.signal });
		await turn();
		assert.equal(attempt?.aborted, true);
		assert.equal(replies.length, 0, "a withdrawn owner does not receive a failure or an entry");
	});

	test("real owned Node child uses only its existing locked worker, then revokes exactly the issued lease", {
		timeout: 35_000,
		skip: process.platform === "win32" && process.version !== "v26.15.0",
	}, async t => {
		const { child, exit, port, requests } = await fixture(t);
		const nonce = makeId();
		const observed: { op: string; id: string; hasEntry: boolean }[] = [];
		child.on("message", (packet: Packet) => {
			if (packet.channel === channel && typeof packet.op === "string" && typeof packet.id === "string")
				observed.push({ op: packet.op, id: packet.id, hasEntry: "entry" in packet });
		});
		const armed = waitFor(child, packet => packet.fixture === "armed");
		child.send({ channel: service, version: 1, op: "start", nonce, host, port });
		await armed;
		const coldId = makeId(), firstId = makeId(), secondId = makeId(), busyId = makeId(), retiredId = makeId();
		const ask = (id: string) => exchange(child, envelope(nonce, id, requestOp), p => p.id === id && p.op === resultOp);
		const control = (op: string) => exchange(child, { channel, op: "fixture-" + op }, p => p.fixture === op);
		child.send({ channel, op: "open", id: makeId() });
		child.send(envelope(makeId(), firstId, requestOp));
		child.send({ ...envelope(nonce, firstId, requestOp), unexpected: true });
		assert.equal((await control("state")).started, false);
		assert.equal(observed.length, 0, "old and uncorrelated packets neither start nor claim the host");
		assert.deepEqual(await ask(coldId), envelope(nonce, coldId, resultOp));
		assert.equal((await control("state")).started, false);
		assert.equal((await control("warm")).ok, true);
		assert.equal((await control("state")).started, true);

		const first = await ask(firstId);
		await verifyOfficialEntry(first, nonce, firstId, port);
		assert.deepEqual(await ask(busyId), envelope(nonce, busyId, resultOp));
		child.send(envelope(nonce, makeId(), abortOp));
		const stillLeased = makeId();
		assert.deepEqual(await ask(stillLeased), envelope(nonce, stillLeased, resultOp));

		child.send(envelope(nonce, firstId, abortOp));
		child.send(envelope(nonce, firstId, requestOp));
		const second = await ask(secondId);
		assert.equal(Object.hasOwn(second, "entry"), true);
		assert.equal(observed.filter(row => row.id === firstId).length, 1);
		const revoked = waitFor(child, p => p.id === secondId && p.op === revokedOp);
		assert.equal((await control("close-worker")).ok, true);
		assert.deepEqual(await revoked, envelope(nonce, secondId, revokedOp));
		assert.equal(observed.filter(row => row.op === revokedOp).length, 1);
		assert.deepEqual(await ask(retiredId), envelope(nonce, retiredId, resultOp));
		assert.equal((await control("state")).started, false, "a closed existing worker is never recreated by an entry read");
		assert.equal(requests.length, 0);
		child.disconnect();
		assert.deepEqual(await exit, [2, null]);
	});

	test("the actual Electron-parent IPC adapter obtains and retires a real owned DSH entry", {
		timeout: 35_000,
		skip: process.platform === "win32" && process.version !== "v26.15.0",
	}, async t => {
		const { parentReceipt, joinedControl, exit, requests } = await fixture(t, true);
		assert.ok(parentReceipt);
		const parent = await parentReceipt;
		assert.ok(parent.isLive());
		assert.ok(joinedControl);
		const surface = new AbortController();
		const request = () => parent.requestDshEntry(surface.signal, () => true);
		// This asks the real ready parent/child pipe, not the synthetic
		// legacy opener. No action is allowed to construct a replacement.
		await assert.rejects(request(), /owned DSH window entry is unavailable/u);
		assert.ok(parent.isLive());
		await joinedControl("warm");
		const lease = await request();
		const url = lease.takeEntryUrl();
		let officialRedirect = false;
		try {
			const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
			officialRedirect = response.status === 303 && response.headers.get("location") === "./" &&
				response.headers.get("cache-control") === "no-store" &&
				response.headers.get("referrer-policy") === "no-referrer" &&
				response.headers.getSetCookie().filter(cookie => cookie.startsWith("dsh-auth-")).length === 1;
			await response.body?.cancel();
		} catch { /* Never print the synthetic token or official cookie. */ }
		assert.equal(officialRedirect, true);
		assert.throws(() => lease.takeEntryUrl(), /entry is unavailable/u);
		const revoked = once(lease.signal, "abort", { signal: AbortSignal.timeout(8000) });
		await joinedControl("close");
		await revoked;
		assert.equal(lease.isLive(), false);
		assert.ok(parent.isLive());
		await assert.rejects(request(), /entry is unavailable/u);
		assert.equal(requests.length, 0);
		assert.equal(await parent.stop(), true);
		assert.deepEqual(await exit, [2, null]);
	});

	test("a real child refuses native entry before the Node owner rendezvous", {
		timeout: 20_000,
		skip: process.platform === "win32" && process.version !== "v26.15.0",
	}, async t => {
		const { child, exit, requests } = await fixture(t);
		let response = false;
		child.on("message", (packet: Packet) => { if (packet.channel === channel) response = true; });
		child.send(envelope(makeId(), makeId(), requestOp));
		assert.deepEqual(await exit, [2, null]);
		assert.equal(response, false);
		assert.equal(requests.length, 0);
	});
}

function isPacket(value: unknown): value is Packet {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function waitFor(child: ChildProcess, check: (packet: Packet) => boolean): Promise<Packet> {
	return new Promise((resolve, reject) => {
		const bound = AbortSignal.timeout(12_000);
		const finish = () => {
			child.off("message", receive);
			child.off("exit", refuse);
			bound.removeEventListener("abort", refuse);
		};
		function refuse() {
			finish();
			reject(new Error("Expected fixed synthetic IPC witness did not arrive"));
		}
		function receive(packet: unknown) {
			if (!isPacket(packet) || !check(packet)) return;
			finish();
			resolve(packet);
		}
		child.on("message", receive);
		child.once("exit", refuse);
		bound.addEventListener("abort", refuse, { once: true });
	});
}

async function exchange(child: ChildProcess, sent: object, match: (packet: Packet) => boolean) {
	const pending = waitFor(child, match);
	child.send(sent);
	return pending;
}

async function verifyOfficialEntry(reply: Packet, nonce: string, id: string, classroomPort: number) {
	const { entry, ...head } = reply;
	assert.deepEqual(head, envelope(nonce, id, resultOp));
	assert.ok(isPacket(entry) && Object.keys(entry).length === 2 &&
		typeof entry.origin === "string" && typeof entry.entryUrl === "string", "the exact private entry shape");
	const origin = new URL(entry.origin);
	assert.ok(origin.origin === entry.origin && origin.protocol === "http:" &&
		origin.hostname === host && Number(origin.port) !== classroomPort);
	assert.ok(entry.entryUrl.startsWith(entry.origin + "/?token="));
	let proof = false;
	try {
		const response = await fetch(entry.entryUrl, { redirect: "manual", signal: AbortSignal.timeout(5000) });
		proof = response.status === 303 && response.headers.get("location") === "./" &&
			response.headers.get("referrer-policy") === "no-referrer" &&
			response.headers.getSetCookie().some(cookie => cookie.startsWith("dsh-auth-"));
		await response.body?.cancel();
	} catch { /* Don't print the synthetic token, URL or headers. */ }
	assert.equal(proof, true, "locked DSH handles the actual local manual redirect");
}

async function fixture(t: TestContext, joined = false) {
	const { home: generated, env, requests, trackChild } = await tutorFixture(t, () => "Native entry never needs a model response.");
	const home = await realpath(generated);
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
	await symlink(await realpath(join(source, "node_modules")), join(runtime, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	await copyFile(process.execPath, node);
	const script = join(standalone, "server.js");
	await writeFile(script, `void import(${JSON.stringify(pathToFileURL(import.meta.filename).href)});`);
	const child = fork(script, [fixtureMode, ...(joined ? [productParentFixture] : [])], {
		cwd: standalone, execPath: node, execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href],
		env: {
			...env, LH_DSH_DEBUG: undefined, NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1",
			LH_DESKTOP_API_SECRET: makeId(), HOSTNAME: host, LH_DATA_DIR: data, LH_AUTH_FILE: join(profile, "auth.json"),
			LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: node, DSH_HOME: dshHome, HOME: home, USERPROFILE: home,
			APPDATA: home, LOCALAPPDATA: home, TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../tsconfig.json"),
		},
		stdio: [joined ? "pipe" : "ignore", "ignore", "ignore", "ipc"], signal: t.signal,
	});
	trackChild(child);
	const exit = once(child, "exit", { signal: AbortSignal.timeout(30_000) });
	void exit.catch(() => {});
	let port: number | undefined;
	let parentReceipt: Promise<BrokerReceipt> | undefined;
	child.on("message", (packet: Packet) => {
		if (packet.fixture !== "bound" || typeof packet.port !== "number") return;
		port = packet.port;
		if (joined) {
			const { awaitPrivateBetaServiceReceipt } = createRequire(import.meta.url)("../../electron/windows-private-beta.cjs") as {
				awaitPrivateBetaServiceReceipt(child: ChildProcess, port: number, lifetime: AbortSignal): Promise<BrokerReceipt>;
			};
			// The fixture discloses its synthetic listener port before
			// the real child emits its authenticated hello.
			parentReceipt = awaitPrivateBetaServiceReceipt(child, port, t.signal);
			void parentReceipt.catch(() => {});
		}
	});
	const hello = await waitFor(child, p => p.channel === service && p.op === "hello");
	assert.deepEqual(hello, { channel: service, version: 1, op: "hello" });
	assert.equal(typeof port, "number");
	const joinedControl = joined ? async (op: "warm" | "close") => {
		assert.ok(child.stdin?.writable);
		child.stdin.write(op + "\n");
		const file = join(home, "fixture-owned-parent-" + op);
		const deadline = performance.now() + 12_000;
		while (performance.now() < deadline) {
			let result = "";
			try { result = await readFile(file, "utf8"); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			if (result === "ready") return;
			assert.equal(result, "", "the test-only child control could not be performed");
			await delay(20);
		}
		assert.fail("Expected isolated child control did not arrive");
	} : undefined;
	return { child, exit, port: port!, requests, parentReceipt, joinedControl };
}

async function bootFixture() {
	const listener = createServer((_req, res) => res.writeHead(404).end());
	try {
		await new Promise<void>(ready => listener.listen(0, host, ready));
		const address = listener.address();
		assert.ok(address && typeof address === "object");
		process.env.PORT = String(address.port);
		process.env.__NEXT_PRIVATE_ORIGIN = `http://${host}:${address.port}`;
		process.send!({ fixture: "bound", port: address.port });
		const { registerOwnedPrivateBeta } = await import("../../src/server/private-dsh-beta-instrumentation.ts");
		await registerOwnedPrivateBeta();
		const { readPrivateBetaDshDefault, shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
		if (process.argv[3] === productParentFixture) {
			// Exercise the production pipe without inserting synthetic
			// control packets into its authenticated protocol. Only this
			// test child recognizes two fixed commands on private stdin.
			const home = process.env.HOME;
			assert.ok(home);
			let input = "";
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (data: string) => {
				input += data;
				if (input.length > 16) return process.stdin.destroy();
				if (!input.endsWith("\n")) return;
				const op = input.slice(0, -1);
				input = "";
				if (op !== "warm" && op !== "close") return process.stdin.destroy();
				void Promise.resolve().then(async () => {
					if (op === "warm") await readPrivateBetaDshDefault();
					else await shutdownDshRuntime();
				}).then(
					() => writeFile(join(home, "fixture-owned-parent-" + op), "ready", { flag: "wx", mode: 0o600 }),
					() => writeFile(join(home, "fixture-owned-parent-" + op), "unavailable", { flag: "wx", mode: 0o600 }),
				).catch(() => process.stdin.destroy());
			});
			return;
		}
		// Test-only controls use opcodes the real production handler ignores;
		// the runtime/profile here are throwaway and never open a real account.
		process.on("message", (packet: Packet) => {
			if (packet.channel !== channel) return;
			if (packet.op === "fixture-state") process.send?.({ fixture: "state", started: "__lhDshRuntime" in globalThis });
			if (packet.op === "fixture-warm")
				void readPrivateBetaDshDefault().then(() => process.send?.({ fixture: "warm", ok: true }),
					() => process.send?.({ fixture: "warm", ok: false }));
			if (packet.op === "fixture-close-worker")
				void shutdownDshRuntime().then(() => process.send?.({ fixture: "close-worker", ok: true }),
					() => process.send?.({ fixture: "close-worker", ok: false }));
		});
		process.send!({ fixture: "armed" });
	} catch {
		listener.close();
		process.exitCode = 2;
		if (process.connected) process.disconnect();
	}
}
