import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { runOwnedPrivateBetaProductWindow } = require("../electron/windows-private-beta-product-main.cjs");
const { BETA, classifyBuild } = require("../electron/windows-private-beta.cjs");
const { PRODUCT_BETA } = require("../electron/windows-private-beta-product-build.cjs");

function metadata(stamp: typeof PRODUCT_BETA) {
	return {
		name: stamp.name, productName: stamp.productName, main: "electron/main.cjs",
		learnharnessPrivateAppId: stamp.appId, learnharnessDesktopFlavor: stamp.flavor,
	};
}

test("the isolated native product stamp is neither the former QA nor a stable fallback", () => {
	const execPath = "C:\\Synthetic\\LearnHarnessDshPrivateBeta.exe";
	const valid = { platform: "win32", arch: "x64", packaged: true, execPath };
	assert.equal(classifyBuild(metadata(PRODUCT_BETA), valid), "private-beta-product");
	assert.equal(classifyBuild(metadata(BETA), { ...valid, execPath: "C:\\Synthetic\\LearnHarnessDshBeta.exe" }), "private-beta");
	for (const field of Object.keys(metadata(PRODUCT_BETA))) {
		assert.equal(classifyBuild({ ...metadata(PRODUCT_BETA), [field]: undefined }, valid), "invalid-beta");
	}
	for (const invalid of [
		{ execPath: "C:\\Synthetic\\LearnHarnessDshBeta.exe" }, { arch: "arm64" }, { packaged: false }, { platform: "linux" },
	]) assert.equal(classifyBuild(metadata(PRODUCT_BETA), { ...valid, ...invalid }), "invalid-beta");
	assert.equal(classifyBuild({ main: "electron/main.cjs", name: "learnharness" }, valid), "invalid-beta");
	assert.notEqual(PRODUCT_BETA.appId, BETA.appId);
});

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>(fulfill => { resolve = fulfill; });
	return { promise, resolve };
}

type Flags = {
	noOwner?: boolean;
	noBootstrap?: boolean;
	noAdmission?: boolean;
	ownerLostAtMenu?: boolean;
	confirmExit?: boolean;
	cantObserveDestroy?: boolean;
	reportThrows?: boolean;
};

function fakeProduct(flags: Flags = {}) {
	const trace: string[] = [];
	const observations: string[] = [];
	const gone = deferred<void>();
	const admit = deferred<boolean>();
	const intent = deferred<void>();
	const shown = deferred<void>();
	const windowOptions = { show: false, webPreferences: { sandbox: true } };
	let osWindow: BrowserWindow | undefined;
	let active = false, lost = false, ready = false, disposed = false, lifetime: AbortSignal | undefined;
	const app = Object.assign(new EventEmitter(), { isReady: () => ready });
	const receipt = {
		isLive: () => !lost && !disposed && lifetime?.aborted === false,
		whenLost: () => gone.promise,
		async stop() {
			assert.equal(lifetime?.aborted, true);
			assert.ok(osWindow === undefined || osWindow.destroyed);
			trace.push("stop-owned-child");
			return flags.confirmExit !== false;
		},
	};
	class BrowserWindow extends EventEmitter {
		visible = false;
		destroyed = false;
		constructor(opts: unknown) {
			super();
			assert.equal(opts, windowOptions);
			assert.equal(ready, true);
			assert.ok(!osWindow);
			osWindow = this;
			trace.push("create-hidden-window");
		}
		removeMenu() {
			assert.ok(active);
			assert.equal(this.visible, false);
			trace.push("remove-menu");
			if (flags.ownerLostAtMenu) { lost = true; gone.resolve(); }
		}
		show() {
			assert.ok(active);
			assert.ok(receipt.isLive());
			this.visible = true;
			trace.push("show-classroom");
			shown.resolve();
		}
		destroy() {
			this.destroyed = true;
			this.visible = false;
			trace.push("destroy-owned-window");
		}
		isVisible() { return this.visible; }
		isDestroyed() { return this.destroyed && !flags.cantObserveDestroy; }
	}
	const electron = { app, BrowserWindow };
	const operation = runOwnedPrivateBetaProductWindow(electron, {
		async start({ port, desktopCapability, lifetime: signal }: { port: number; desktopCapability: string; lifetime: AbortSignal }) {
			assert.equal(port, 45010);
			assert.ok(/^[a-f0-9]{64}$/u.test(desktopCapability));
			assert.equal(signal.aborted, false);
			trace.push("start-owned-child");
			lifetime = signal;
			if (flags.noOwner) { lost = true; gone.resolve(); }
			return receipt;
		},
	}, async () => 45010, async (candidate: unknown) => {
		assert.equal(candidate, app);
		ready = true;
	}, (candidate: unknown, port: number, live: () => boolean) => {
		assert.equal(candidate, electron);
		assert.equal(port, 45010);
		assert.equal(live(), true);
		return {
			windowOptions,
			async prepareDirectProduct(signal: AbortSignal) {
				assert.equal(signal, lifetime);
				trace.push("prove-direct");
			},
			async observe(win: BrowserWindow, signal: AbortSignal) {
				assert.equal(win, osWindow);
				assert.equal(signal, lifetime);
				assert.equal(win.visible, false);
				trace.push("observe-bootstrap");
				return {
					isCurrent: () => flags.noBootstrap !== true,
					prepareProductClassroom(actualWindow: BrowserWindow, receipt: { onRevoked(): void }) {
						assert.equal(actualWindow, win);
						assert.equal(typeof receipt.onRevoked, "function");
						trace.push("prepare-classroom");
						return {
							enterProductClassroom() {
								trace.push("one-private-intent");
								intent.resolve();
								return true;
							},
							whenActive: () => admit.promise,
							isActive: () => active && flags.noAdmission !== true,
						};
					},
				};
			},
		};
	}, (stage: string) => {
		observations.push(stage);
		if (flags.reportThrows) throw new Error("synthetic unavailable pipe");
	}) as Promise<void>;
	return {
		operation, trace, observations, app, shown: shown.promise, intent: intent.promise,
		grant() { active = true; admit.resolve(true); },
		lose() { lost = true; gone.resolve(); },
		close() { osWindow?.emit("close"); },
		assertReleased() {
			assert.equal(app.listenerCount("before-quit"), 0);
			assert.equal(app.listenerCount("window-all-closed"), 0);
			disposed = true;
		},
	};
}

test("the product remains hidden until its own admitted classroom; ordinary close joins just its owned child", { timeout: 2000 }, async () => {
	const f = fakeProduct();
	await f.intent;
	assert.deepEqual(f.observations, []);
	assert.deepEqual(f.trace, [
		"start-owned-child", "prove-direct", "create-hidden-window", "observe-bootstrap", "prepare-classroom", "one-private-intent",
	]);
	f.grant();
	await f.shown;
	f.close();
	await f.operation;
	assert.deepEqual(f.trace.slice(-4), ["remove-menu", "show-classroom", "destroy-owned-window", "stop-owned-child"]);
	assert.deepEqual(f.observations, ["CLASSROOM_READY", "OWNER_CLOSED"]);
	f.assertReleased();
});

test("a loss before native classroom admission cannot show a canvas or leave children", { timeout: 2000 }, async () => {
	const f = fakeProduct();
	const rejected = assert.rejects(f.operation, /could not be opened/u);
	await f.intent;
	f.lose();
	await rejected;
	assert.deepEqual(f.trace.slice(-2), ["destroy-owned-window", "stop-owned-child"]);
	assert.ok(!f.trace.includes("show-classroom"));
	assert.deepEqual(f.observations, []);
	f.assertReleased();
});

for (const [description, flags] of [
	["missing child ownership", { noOwner: true }], ["missing bootstrap witness", { noBootstrap: true }],
	["unconfirmed native admission", { noAdmission: true }], ["loss during native preparation", { ownerLostAtMenu: true }],
] as const) test(description + " never publishes a product window", { timeout: 2000 }, async () => {
	const f = fakeProduct(flags);
	const rejected = assert.rejects(f.operation, /could not be opened/u);
	if ("noAdmission" in flags || "ownerLostAtMenu" in flags) {
		await f.intent;
		f.grant();
	}
	await rejected;
	assert.equal(f.trace.at(-1), "stop-owned-child");
	assert.ok(!f.trace.includes("show-classroom"));
	assert.deepEqual(f.observations, []);
	f.assertReleased();
});

test("failure to confirm owned process shutdown is not a normal application exit", { timeout: 2000 }, async () => {
	const f = fakeProduct({ confirmExit: false });
	const rejected = assert.rejects(f.operation, /could not be opened/u);
	await f.intent;
	f.grant();
	await f.shown;
	f.close();
	await rejected;
	assert.deepEqual(f.trace.slice(-2), ["destroy-owned-window", "stop-owned-child"]);
	assert.deepEqual(f.observations, ["CLASSROOM_READY"]);
	f.assertReleased();
});

test("an unusable observer cannot turn a qualified, normally closed product into a failure", { timeout: 2000 }, async () => {
	const f = fakeProduct({ reportThrows: true });
	await f.intent;
	f.grant();
	await f.shown;
	f.close();
	await f.operation;
	assert.deepEqual(f.observations, ["CLASSROOM_READY", "OWNER_CLOSED"]);
	f.assertReleased();
});

test("a missing window-destruction observation does not change the normal exit result", { timeout: 2000 }, async () => {
	const f = fakeProduct({ cantObserveDestroy: true });
	await f.intent;
	f.grant();
	await f.shown;
	f.close();
	await f.operation;
	assert.deepEqual(f.observations, ["CLASSROOM_READY"]);
	f.assertReleased();
});
