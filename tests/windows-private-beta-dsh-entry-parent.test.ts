import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

type EntryLease = {
	readonly origin: string;
	readonly signal: AbortSignal;
	isLive(): boolean;
	takeEntryUrl(): string;
	release(): void;
};
type OwnedReceipt = {
	isLive(): boolean;
	whenLost(): Promise<void>;
	requestDshEntry(signal: AbortSignal, isCurrent: () => boolean): Promise<EntryLease>;
	stop(): Promise<boolean>;
};
type Mode = "normal" | "delayed" | "refused" | "workerLost" | "failedService" | "badOrigin" | "badNonce" |
	"samePort" | "wrongId" | "legacy" | "extraKey" | "badToken";
const require = createRequire(import.meta.url);
const { awaitPrivateBetaServiceReceipt } = require("../electron/windows-private-beta.cjs") as {
	awaitPrivateBetaServiceReceipt(child: ReturnType<typeof fork>, port: number, signal: AbortSignal): Promise<OwnedReceipt>;
};
const refused = /^Error: The owned DSH window entry is unavailable\.$/u;
const origin = "http://127.0.0.1:44001";
const token = Buffer.alloc(32, 11).toString("base64url");
const fixtureEntry = origin + "/?token=" + token;
const classroomPort = 44002;

/**
 * Real Node IPC, no listener, no Electron or DSH. Only the product parent
 * consumes the packets. Synthetic claims here are not native UI evidence.
 */
function syntheticPrivatePeer() {
	const mode = process.argv[2];
	const control = "lh:windows-private-beta-service";
	let ownerNonce: string | undefined;
	let port: number | undefined;
	let sequence = 0;
	const aborted = new Set<string>();
	process.on("message", (packet: unknown) => {
		const p = packet as { channel?: unknown; op?: unknown; nonce?: unknown; id?: unknown; port?: unknown; host?: unknown; version?: unknown };
		if (!ownerNonce && p?.channel === control && p.op === "start" && p.version === 1 && typeof p.nonce === "string" &&
			/^[a-f0-9]{64}$/u.test(p.nonce) && typeof p.port === "number" && p.host === "127.0.0.1") {
			ownerNonce = p.nonce;
			port = p.port;
			process.send?.({ ...p, op: "owned-ready" });
			return;
		}
		if (p?.channel !== "lh:dsh" || p.version !== 1 || p.nonce !== ownerNonce || typeof p.id !== "string" ||
			!/^[a-f0-9]{64}$/u.test(p.id) || Object.keys(p).length !== 5) {
			process.exitCode = 3;
			process.disconnect();
			return;
		}
		const id = p.id;
		if (p.op === "private-beta-entry-abort") {
			aborted.add(id);
			return;
		}
		if (p.op !== "private-beta-entry-request") {
			process.exitCode = 3;
			process.disconnect();
			return;
		}
		sequence += 1;
		const index = sequence;
		const serviceOrigin = mode === "samePort" ? "http://127.0.0.1:" + port :
			mode === "badOrigin" ? "http://localhost:44001" : "http://127.0.0.1:44001";
		const encoded = mode === "badToken" ? "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB" :
			Buffer.alloc(32, mode === "delayed" && index > 1 ? 12 : 11).toString("base64url");
		const packetBase = { channel: "lh:dsh", version: 1, nonce: ownerNonce, id };
		const response = {
			...packetBase, op: "private-beta-entry-result",
			...(mode === "refused" ? {} : { entry: { origin: serviceOrigin, entryUrl: serviceOrigin + "/?token=" + encoded } }),
		};
		// This function is serialized into a standalone child. A nested
		// named declaration can acquire an outer name helper under tsx;
		// method syntax keeps the published function closure self-contained.
		const peer = {
			publish() {
				if (!process.connected) return;
				if (mode === "legacy") {
					process.send?.({ channel: "lh:dsh", op: "entry", id, url: serviceOrigin + "/?token=" + encoded });
					return;
				}
				process.send?.({
					...response,
					...(mode === "badNonce" ? { nonce: "1".repeat(64) } : {}),
					...(mode === "wrongId" ? { id: "c".repeat(64) } : {}),
					...(mode === "extraKey" ? { detail: "untrusted diagnostic" } : {}),
				});
			}
		};
		if (mode === "delayed" && index === 1) {
			// Intentionally publish a well-shaped late response even after
			// release; a buggy peer cannot grant a stale parent lease.
			setTimeout(peer.publish, 100);
			return;
		}
		if (mode === "delayed" && index > 1 && aborted.size !== 1) {
			process.exitCode = 3;
			process.disconnect();
			return;
		}
		peer.publish();
		if (mode === "workerLost") setTimeout(() => process.send?.({ ...packetBase, op: "private-beta-entry-revoked" }), 100);
		if (mode === "failedService") setTimeout(() => process.exit(0), 115);
	});
	process.send?.({ channel: control, version: 1, op: "hello" });
}

async function fixture(t: TestContext, mode: Mode) {
	const cwd = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-owned-native-dsh-entry-"));
	const file = path.join(cwd, "synthetic-peer.cjs");
	fs.writeFileSync(file, "(" + syntheticPrivatePeer.toString() + ")();\n", { flag: "wx", mode: 0o600 });
	const child = fork(file, [mode], {
		cwd, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
		env: {
			SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
			TEMP: cwd, TMP: cwd, TMPDIR: cwd, HOME: cwd, USERPROFILE: cwd, NODE_ENV: "test",
		},
	});
	const exit = once(child, "exit");
	void exit.catch(() => {});
	const service = new AbortController();
	t.after(async () => {
		service.abort();
		if (child.exitCode === null && child.signalCode === null) {
			await Promise.race([exit.catch(() => {}), delay(2_600, undefined, { ref: false })]);
		}
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	const receipt = await awaitPrivateBetaServiceReceipt(child, classroomPort, service.signal);
	return { receipt, exit, service };
}

test("the owned parent consumes a native launch locally exactly once and retains the same lease until explicit close", { timeout: 8_000 }, async t => {
	const { receipt, exit } = await fixture(t, "normal");
	const surface = new AbortController();
	assert.equal(JSON.stringify(receipt), "{}");
	await assert.rejects(receipt.requestDshEntry(surface.signal, () => false), refused);
	const pending = receipt.requestDshEntry(surface.signal, () => true);
	await assert.rejects(receipt.requestDshEntry(surface.signal, () => true), refused);
	const lease = await pending;
	assert.equal(lease.origin, origin);
	assert.ok(lease.isLive() && !lease.signal.aborted);
	assert.equal(Object.isFrozen(lease), true);
	assert.ok(!JSON.stringify(lease).includes(token));
	assert.equal(lease.takeEntryUrl(), fixtureEntry);
	assert.throws(() => lease.takeEntryUrl(), refused);
	await assert.rejects(receipt.requestDshEntry(surface.signal, () => true), refused);
	lease.release();
	assert.ok(lease.signal.aborted);
	assert.equal(lease.isLive(), false);
	const reopened = await receipt.requestDshEntry(surface.signal, () => true);
	// The SDK's process token is not inherently one-use; only each native
	// local receipt is consumed. Explicit close and a new lease are distinct.
	assert.equal(reopened.takeEntryUrl(), fixtureEntry);
	surface.abort();
	assert.ok(reopened.signal.aborted);
	assert.equal(receipt.isLive(), true);
	assert.equal(await receipt.stop(), true);
	assert.deepEqual(await exit, [0, null]);
});

test("owner abort before a response does not promote its late result to the next valid window", { timeout: 8_000 }, async t => {
	const { receipt } = await fixture(t, "delayed");
	const first = new AbortController();
	const failed = assert.rejects(receipt.requestDshEntry(first.signal, () => true), refused);
	first.abort();
	await failed;
	const next = await receipt.requestDshEntry(new AbortController().signal, () => true);
	const newToken = Buffer.alloc(32, 12).toString("base64url");
	assert.equal(next.takeEntryUrl(), origin + "/?token=" + newToken);
	await delay(150);
	assert.ok(next.isLive());
	next.release();
	assert.equal(await receipt.stop(), true);
});

test("absence or drift of the active owning surface cannot leave a usable URL", { timeout: 8_000 }, async t => {
	const { receipt } = await fixture(t, "normal");
	let owning = true;
	const signal = new AbortController().signal;
	const lease = await receipt.requestDshEntry(signal, () => owning);
	owning = false;
	assert.throws(() => lease.takeEntryUrl(), refused);
	assert.equal(lease.signal.aborted, true);
	await assert.rejects(receipt.requestDshEntry(signal, () => false), refused);
	assert.equal(await receipt.stop(), true);
});

test("a supervised worker revokes the matching held lease without reopening the stable path", { timeout: 8_000 }, async t => {
	const { receipt } = await fixture(t, "workerLost");
	const lease = await receipt.requestDshEntry(new AbortController().signal, () => true);
	await once(lease.signal, "abort");
	assert.equal(receipt.isLive(), true);
	assert.throws(() => lease.takeEntryUrl(), refused);
	assert.equal(await receipt.stop(), true);
});

test("a disappearing owned service cuts its existing window authority", { timeout: 8_000 }, async t => {
	const { receipt } = await fixture(t, "failedService");
	const lease = await receipt.requestDshEntry(new AbortController().signal, () => true);
	await receipt.whenLost();
	assert.equal(receipt.isLive(), false);
	assert.ok(lease.signal.aborted);
	assert.throws(() => lease.takeEntryUrl(), refused);
	assert.equal(await receipt.stop(), true);
});

test("a fixed refusal carries no entry and leaves the supervised service alive", { timeout: 8_000 }, async t => {
	const { receipt } = await fixture(t, "refused");
	await assert.rejects(receipt.requestDshEntry(new AbortController().signal, () => true), refused);
	assert.ok(receipt.isLive());
	assert.equal(await receipt.stop(), true);
});

for (const mode of ["badOrigin", "samePort", "badNonce", "wrongId", "legacy", "extraKey", "badToken"] as const) {
	test("the private owner fails closed on " + mode, { timeout: 8_000 }, async t => {
		const { receipt } = await fixture(t, mode);
		await assert.rejects(receipt.requestDshEntry(new AbortController().signal, () => true), refused);
		await receipt.whenLost();
		assert.equal(receipt.isLive(), false);
		assert.equal(await receipt.stop(), true);
	});
}
