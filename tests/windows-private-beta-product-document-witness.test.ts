import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
type Receipt = { isCurrent(): boolean; takeFrame(window: unknown): unknown };
type DocumentEvent = { requestId: number; main: boolean; url: string; status: number; processId: number; routingId: number };
type Witness = {
	started(details: unknown): boolean;
	requested(details: unknown): boolean;
	committed(event: DocumentEvent): boolean;
	finished(event: DocumentEvent): boolean;
	enterClassroom(): boolean;
	revoke(): boolean;
	whenBootstrapProved(): Promise<boolean>;
	whenClassroomProved(): Promise<Receipt | null>;
};
const { createPrivateBetaProductDocumentWitness } = require("../electron/windows-private-beta-product-document-witness.cjs") as {
	createPrivateBetaProductDocumentWitness(options: unknown): Witness;
};
const channel = "lh:private-beta:classroom-context";
const origin = "http://127.0.0.1:45678";
const bootUrl = origin + "/__lh_beta_bootstrap";
const classroomUrl = origin + "/chat/new";
type Command = { version: number; op: string; nonce: string };
class Port extends EventEmitter {
	sent: Command[] = [];
	started = false;
	closed = false;
	start() { this.started = true; }
	postMessage(command: Command) {
		assert.equal(this.closed, false);
		this.sent.push(command);
	}
	close() {
		if (this.closed) return;
		this.closed = true;
		this.emit("close");
	}
	context(contextId: string, override: Partial<Command> = {}) {
		const last = this.sent.at(-1);
		assert.ok(last && last.op === "challenge");
		this.emit("message", { ports: [], data: { ...last, op: "context", contextId, ...override } });
	}
}

function fixture() {
	const frame = {
		url: "about:blank", origin: "null", processId: 17, routingId: 20, frameTreeNodeId: 4,
		frameToken: "same-frame", parent: null, detached: false, frames: [] as object[], isDestroyed: () => false,
	};
	const ipc = new EventEmitter();
	const session = { isPersistent: () => false, storagePath: null, getPreloadScripts: () => [] as object[] };
	const contents = Object.assign(new EventEmitter(), {
		id: 3, session, ipc, mainFrame: frame, getType: () => "window", isDestroyed: () => false,
		isLoadingMainFrame: () => false, getURL() { return this.mainFrame.url; },
	});
	const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false, isVisible: () => false });
	const lifetime = new AbortController();
	let ownerLive = true, revoked = 0;
	const options = {
		mainWindow: window, session, origin, lifetime: lifetime.signal, isOwnerLive: () => ownerLive,
		resolveFrame: (pid: number, rid: number) => contents.mainFrame.processId === pid && contents.mainFrame.routingId === rid
			? contents.mainFrame : null,
		ownedWindowFor: (from: unknown) => from === contents ? window : null,
		onRevoked: () => { revoked++; },
	};
	const witness = createPrivateBetaProductDocumentWitness(options);
	function start(url = bootUrl, overrides: Record<string, unknown> = {}) {
		return witness.started({
			url, isMainFrame: true, isSameDocument: false, frame,
			initiator: url === classroomUrl ? frame : null, ...overrides,
		});
	}
	function request(url = bootUrl, overrides: Record<string, unknown> = {}) {
		return witness.requested({
			webContents: contents, webContentsId: contents.id, resourceType: "mainFrame", method: "GET",
			url, id: url === classroomUrl ? 72 : 71, frame,
			initiatorOrigin: url === classroomUrl ? origin : undefined, ...overrides,
		});
	}
	function facts(url: string, override: Partial<DocumentEvent> = {}) {
		return {
			requestId: url === classroomUrl ? 72 : 71, status: 200, url, main: true,
			processId: frame.processId, routingId: frame.routingId, ...override,
		};
	}
	function commit(url = bootUrl, override: Partial<DocumentEvent> = {}) {
		// Chromium is allowed to reuse the native top frame object for a
		// different document. This fixture intentionally does not replace it.
		frame.url = url;
		frame.origin = origin;
		return witness.committed(facts(url, override));
	}
	function hello(page: string, contextId: string, port = new Port(), overrides: Record<string, unknown> = {}) {
		ipc.emit(channel, {
			type: "frame", sender: contents, senderFrame: frame,
			processId: frame.processId, frameId: frame.routingId, ports: [port], ...overrides,
		}, { version: 1, contextId, page });
		return port;
	}
	function prepare(url = bootUrl) {
		assert.equal(start(url), true);
		assert.equal(request(url), true);
		assert.equal(commit(url), true);
	}
	function finish(url = bootUrl, override: Partial<DocumentEvent> = {}) {
		return witness.finished(facts(url, override));
	}
	async function bootstrap() {
		prepare();
		const port = hello("bootstrap", "realm-boot");
		assert.deepEqual([...port.sent], [], "DOMContentLoaded hello before native finish cannot ask for a challenge");
		assert.equal(finish(), true);
		assert.match(port.sent[0]?.nonce ?? "", /^[a-f0-9]{64}$/u);
		port.context("realm-boot");
		assert.equal(await witness.whenBootstrapProved(), true);
		return port;
	}
	async function classroom() {
		const old = await bootstrap();
		assert.equal(witness.enterClassroom(), true);
		old.close();
		prepare(classroomUrl);
		const next = hello("classroom", "realm-new");
		assert.equal(finish(classroomUrl), true);
		next.context("realm-new");
		const receipt = await witness.whenClassroomProved();
		assert.ok(receipt);
		return { receipt, next };
	}
	return {
		witness, frame, session, contents, ipc, window, lifetime, options, facts, start, request, commit, hello, prepare, finish, bootstrap, classroom,
		revocations: () => revoked, lose: () => { ownerLive = false; },
	};
}

test("native facts gate both contexts, and distinct realm/port is required even on the same top frame", async () => {
	const f = fixture();
	const old = await f.bootstrap();
	assert.equal(f.witness.enterClassroom(), true);
	assert.deepEqual(old.sent.map(command => command.op), ["challenge", "enter"]);
	assert.deepEqual(Object.keys(old.sent[1] ?? {}).sort(), ["nonce", "op", "version"]);
	assert.equal(old.sent[1]?.nonce, old.sent[0]?.nonce);
	f.prepare(classroomUrl);
	const next = f.hello("classroom", "realm-new");
	assert.equal(f.finish(classroomUrl), true);
	assert.deepEqual([...next.sent], [], "a spent bootstrap realm must positively close before the new challenge");
	old.close();
	assert.equal(next.sent[0]?.op, "challenge");
	assert.notEqual(next.sent[0]?.nonce, old.sent[0]?.nonce);
	next.context("realm-new");
	const receipt = await f.witness.whenClassroomProved();
	assert.ok(receipt);
	assert.deepEqual(Object.keys(receipt).sort(), ["isCurrent", "takeFrame"]);
	assert.equal(receipt.takeFrame({}), null);
	assert.equal(receipt.takeFrame(f.window), f.frame);
	assert.equal(receipt.takeFrame(f.window), null);
	assert.equal(receipt.isCurrent(), true);
	assert.deepEqual(next.sent.map(command => command.op), ["challenge"]);
	f.lifetime.abort();
	assert.equal(receipt.isCurrent(), false);
	assert.equal(next.closed, true);
	assert.equal(f.ipc.listenerCount(channel), 0);
	assert.equal(f.revocations(), 1);
});

test("the native request, commit and final finish are independent required facts", async t => {
	const cases = [
		["hello before native start", (f: ReturnType<typeof fixture>) => f.hello("bootstrap", "realm-boot")],
		["matched URL/HTTP status without a native request", (f: ReturnType<typeof fixture>) => { f.start(); f.commit(); }],
		["request from a different webContents", (f: ReturnType<typeof fixture>) => { f.start(); f.request(bootUrl, { webContents: {} }); }],
		["commit from a different native request id", (f: ReturnType<typeof fixture>) => { f.start(); f.request(); f.commit(bootUrl, { requestId: 200 }); }],
		["native finish from a different frame", (f: ReturnType<typeof fixture>) => { f.prepare(); f.finish(bootUrl, { routingId: 200 }); }],
		["native finish for a child frame", (f: ReturnType<typeof fixture>) => { f.prepare(); f.finish(bootUrl, { main: false }); }],
	] as const;
	for (const [name, choose] of cases) await t.test(name, async () => {
		const f = fixture();
		choose(f);
		assert.equal(f.revocations(), 1);
		assert.equal(await f.witness.whenBootstrapProved(), false);
		assert.equal(await f.witness.whenClassroomProved(), null);
		assert.equal(f.witness.enterClassroom(), false);
	});
});

test("native IPC must be exactly from the current top frame and its captured coordinates", async t => {
	for (const wrong of ["sender", "null frame", "child frame", "process", "routing", "two ports"] as const) {
		await t.test(wrong, async () => {
			const f = fixture();
			f.prepare();
			assert.equal(f.finish(), true);
			const first = new Port();
			const extra = new Port();
			const variant = {
				sender: { sender: {} },
				"null frame": { senderFrame: null },
				"child frame": { senderFrame: { ...f.frame, parent: f.frame } },
				process: { processId: 99 },
				routing: { frameId: 99 },
				"two ports": { ports: [first, extra] },
			};
			f.hello("bootstrap", "realm-boot", first, variant[wrong]);
			assert.deepEqual(first.sent, []);
			assert.equal(first.closed, true);
			if (wrong === "two ports") assert.equal(extra.closed, true);
			assert.equal(await f.witness.whenClassroomProved(), null);
			assert.equal(f.revocations(), 1);
		});
	}
});

test("unknown properties and stale or duplicate challenge replies are terminal", async t => {
	for (const wrong of ["wrong nonce", "wrong context", "duplicate", "accessor"] as const) {
		await t.test(wrong, async () => {
			const f = fixture();
			f.prepare();
			assert.equal(f.finish(), true);
			const port = new Port();
			let reads = 0;
			if (wrong === "accessor") {
				const malformed = {
					version: 1, page: "bootstrap", get contextId() { reads++; return "realm-boot"; },
				};
				f.ipc.emit(channel, {
					type: "frame", sender: f.contents, senderFrame: f.frame, processId: f.frame.processId,
					frameId: f.frame.routingId, ports: [port],
				}, malformed);
				assert.equal(reads, 0);
				assert.deepEqual(port.sent, []);
			} else {
				f.hello("bootstrap", "realm-boot", port);
				if (wrong === "wrong nonce") port.context("realm-boot", { nonce: "a".repeat(64) });
				else if (wrong === "wrong context") port.context("realm-unclaimed");
				else {
					port.context("realm-boot");
					assert.equal(await f.witness.whenBootstrapProved(), true);
					port.context("realm-boot");
				}
			}
			assert.equal(f.witness.enterClassroom(), false);
			assert.equal(await f.witness.whenClassroomProved(), null);
			assert.equal(port.closed, true);
			assert.equal(f.revocations(), 1);
		});
	}
});

test("same frame or a current exact classroom URL never reuses the earlier realm", async t => {
	for (const wrong of ["reuse context", "reuse endpoint", "wrong start", "crosses owner", "early old close"] as const) {
		await t.test(wrong, async () => {
			const f = fixture();
			const old = await f.bootstrap();
			if (wrong === "early old close") {
				old.close();
				assert.equal(f.witness.enterClassroom(), false);
			} else {
				assert.equal(f.witness.enterClassroom(), true);
				if (wrong === "wrong start") assert.equal(f.start(classroomUrl, { isSameDocument: true }), false);
				else {
					old.close();
					f.prepare(classroomUrl);
					if (wrong === "crosses owner") f.lose();
					const config = wrong === "reuse context" ? "realm-boot" : "realm-new";
					const port = wrong === "reuse endpoint" ? old : new Port();
					const atStart = port.sent.length;
					f.hello("classroom", config, port);
					assert.equal(port.sent.length, atStart);
					assert.equal(port.closed, true);
				}
			}
			assert.equal(await f.witness.whenClassroomProved(), null);
			assert.equal(f.revocations(), 1);
		});
	}
});

test("startup deadline, native loss, and any subsequent navigation neither rearm nor preserve a revoked receipt", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const absent = fixture();
	absent.prepare();
	absent.finish();
	t.mock.timers.tick(8_001);
	assert.equal(await absent.witness.whenClassroomProved(), null);
	assert.equal(absent.ipc.listenerCount(channel), 0);
	assert.equal(absent.revocations(), 1);
	t.mock.timers.reset();
	for (const stop of ["redirect", "renderer", "port", "owner", "navigation"] as const) {
		const f = fixture();
		const { receipt, next } = await f.classroom();
		if (stop === "redirect") f.witness.revoke(); // Called synchronously by the owning dispatcher.
		if (stop === "renderer") f.contents.emit("render-process-gone");
		if (stop === "port") next.close();
		if (stop === "owner") f.lose();
		if (stop === "navigation") assert.equal(f.start(classroomUrl), false);
		assert.equal(receipt.isCurrent(), false);
		assert.equal(receipt.takeFrame(f.window), null);
		assert.equal(f.witness.enterClassroom(), false);
		assert.equal(f.revocations(), 1);
		assert.equal(next.closed, true);
	}
});
