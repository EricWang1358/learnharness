import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createPluginHost, type PluginHostDependencies } from "../src/server/plugin-host.ts";
import type { PluginBackendContext } from "../src/core/plugins.ts";

function latch() {
	let release!: () => void;
	const promise = new Promise<void>(resolve => { release = resolve; });
	return { promise, release };
}

// Failure guard only. Assertions below rely on the held promise, not a
// particular filesystem speed or an activation finishing in N milliseconds.
async function beforeRelease(work: Promise<unknown>) {
	let timer!: ReturnType<typeof setTimeout>;
	try {
		await Promise.race([work, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(Error("Unrelated work waited for a paused backend")), 2000);
		})]);
	} finally { clearTimeout(timer); }
}

function fixture(t: TestContext, ids = ["official"]) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-plugin-isolation-"));
	const directory = path.join(root, "plugins");
	const core = { directory: path.join(root, "core"), dataDirectory: path.join(root, "core-data"), ids };
	const state = path.join(root, "plugins-state.json");
	const started: string[] = [];
	const hooks: Record<string, unknown> = {};
	const deps: PluginHostDependencies = {
		directory, core, appVersion: "0.4.1",
		createServices({ manifest }) {
			started.push(manifest.id);
			return { learning: hooks, agents: { dispose() {} }, workers: { dispose() {} } } as unknown as ReturnType<PluginHostDependencies["createServices"]>;
		},
	};
	function add(id: string, source = "exports.activate = ctx => { ctx.handle('proof', () => ctx.manifest.id); };") {
		const code = ids.includes(id) ? path.join(core.directory, id) : path.join(directory, id, "dist");
		fs.mkdirSync(path.join(code, "assets"), { recursive: true });
		fs.writeFileSync(path.join(code, "manifest.json"), JSON.stringify({
			id, name: id, apiVersion: 1, version: "1.0.0", minAppVersion: deps.appVersion, main: "main.js", backend: "backend.cjs",
		}));
		fs.writeFileSync(path.join(code, "main.js"), "export function activate() {}");
		fs.writeFileSync(path.join(code, "backend.cjs"), source);
		fs.writeFileSync(path.join(code, "assets", "proof.txt"), "first build");
		return code;
	}
	const host = createPluginHost(deps);
	t.after(async () => {
		await host.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});
	return { root, directory, core, state, started, deps, host, add, hooks };
}

test("disabled Core discovery reads only manifests, then fixes all bytes of the admitted package", async t => {
	const f = fixture(t, ["official", "other"]);
	const code = f.add("official");
	f.add("other");
	const reads: string[] = [];
	const read = fs.readFileSync;
	const mock = t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
		if (typeof file === "string" && file.startsWith(f.core.directory + path.sep)) {
			reads.push(path.relative(f.core.directory, file).split(path.sep).join("/"));
		}
		return Reflect.apply(read, fs, [file, ...args]);
	});
	syncBuiltinESMExports();
	try {
		await f.host.initialize();
		await f.host.refresh();
		assert.deepEqual(reads, ["official/manifest.json", "other/manifest.json", "official/manifest.json", "other/manifest.json"]);
		assert.ok(f.host.list().every(pkg => !pkg.revision && pkg.status === "disabled"));
		assert.equal(fs.existsSync(f.core.dataDirectory), false);
		reads.length = 0;
		await f.host.setEnabled("official", true);
		assert.ok(reads.includes("official/assets/proof.txt"));
		assert.ok(!reads.some(file => file.startsWith("other/") && file !== "other/manifest.json"));
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(f.started, ["official"]);
	const current = () => f.host.list().find(pkg => pkg.id === "official")!;
	const revision = current().revision;
	assert.match(revision, /^[0-9a-f]{64}$/);
	const asset = () => Buffer.from(f.host.asset("official", ["assets", "proof.txt"]).bytes).toString();
	assert.equal(asset(), "first build");
	fs.writeFileSync(path.join(code, "assets", "proof.txt"), "other build");
	await f.host.refresh();
	assert.equal(current().revision, revision);
	assert.match(current().error!, /Restart required/);
	assert.equal(asset(), "first build");
	await f.host.setEnabled("official", false);
	await f.host.setEnabled("official", true);
	assert.equal(current().status, "error");
	assert.equal(current().revision, revision);
	assert.deepEqual(f.started, ["official"]);
});

test("a changed unadmitted Core package cannot be evaluated under its discovered manifest", async t => {
	const f = fixture(t, ["official", "other"]);
	const code = f.add("official");
	const other = f.add("other");
	await f.host.initialize();
	fs.writeFileSync(path.join(code, "backend.cjs"), "throw Error('replacement executed')");
	const filename = path.join(other, "manifest.json");
	fs.writeFileSync(filename, fs.readFileSync(filename, "utf8").replace("1.0.0", "2.0.0"));
	for (const id of f.core.ids) await f.host.setEnabled(id, true);
	for (const pkg of f.host.list()) {
		assert.equal(pkg.status, "error");
		assert.match(pkg.error!, /Restart required/);
		assert.equal(pkg.manifest!.version, "1.0.0");
		assert.throws(() => f.host.asset(pkg.id, ["main.js"]), /unavailable/);
	}
	assert.deepEqual(f.started, []);
});

test("deferred discovery rejects missing entries and linked assets, and can discover a first complete build", async t => {
	const f = fixture(t, ["official", "other"]);
	const code = f.add("official");
	const other = f.add("other");
	fs.unlinkSync(path.join(code, "main.js"));
	fs.symlinkSync(path.join(code, "assets"), path.join(other, "assets", "link"), "junction");
	await f.host.initialize();
	assert.match(f.host.list()[0]!.error!, /Missing plugin entry/);
	assert.match(f.host.list()[1]!.error!, /Symlinks/);
	assert.deepEqual(f.started, []);
	fs.writeFileSync(path.join(code, "main.js"), "export function activate() {}");
	await f.host.refresh();
	await f.host.setEnabled("official", true);
	assert.equal(f.host.list()[0]!.status, "active");
	assert.deepEqual(f.started, ["official"]);
});

test("directory links revoke pinned Core and community assets, including Windows junctions", async t => {
	const f = fixture(t);
	f.add("official");
	const community = f.add("other");
	await f.host.initialize();
	await f.host.setCommunityEnabled(true);
	for (const [id, folder] of [["official", f.core.directory], ["other", path.dirname(community)]] as const) {
		await f.host.setEnabled(id, true);
		assert.ok(f.host.asset(id, ["main.js"]).bytes.length);
		const moved = path.join(f.root, "moved-" + id);
		fs.renameSync(folder, moved);
		fs.symlinkSync(moved, folder, "junction");
		assert.throws(() => f.host.asset(id, ["main.js"]), /unsafe plugin asset/);
		await f.host.setEnabled(id, false);
		await f.host.setEnabled(id, true);
		assert.equal(f.host.list().find(pkg => pkg.id === id)!.status, "error");
	}
	assert.deepEqual(f.started, ["official", "other"]);
});

test("Core data directory links are refused before services can write on first admission", async t => {
	const f = fixture(t);
	f.add("official");
	const outside = path.join(f.root, "outside");
	fs.mkdirSync(outside);
	await f.host.initialize();
	fs.symlinkSync(outside, f.core.dataDirectory, "junction");
	await f.host.setEnabled("official", true);
	assert.equal(f.host.list()[0]!.status, "error");
	assert.deepEqual(f.started, []);
	assert.deepEqual(fs.readdirSync(outside), []);
});

const pausedBackend = `
	exports.activate = async ctx => {
		const hooks = ctx.learning;
		ctx.handle("proof", () => ctx.manifest.id);
		ctx.cleanup(() => hooks.events.push("registered cleanup"));
		if (!hooks.enter) return;
		hooks.enter(ctx);
		await hooks.hold;
		try { ctx.handle("late", () => 1); } catch { hooks.events.push("refused"); }
		ctx.events.emit("late");
		return () => hooks.events.push("returned cleanup");
	};
`;

function paused(t: TestContext, core = false) {
	const f = fixture(t, core ? ["official", "a-slow"] : ["official"]);
	f.add("official");
	const code = f.add("a-slow", pausedBackend);
	const entered = latch(), gate = latch(), events: string[] = [];
	let context!: PluginBackendContext;
	f.deps.onNotification = event => events.push(event.topic);
	Object.assign(f.hooks, { hold: gate.promise, events, enter(ctx: PluginBackendContext) { context = ctx; entered.release(); } });
	fs.writeFileSync(f.state, JSON.stringify({ version: 1, enabled: {}, communityEnabled: true }));
	return { ...f, code, context: () => context, entered: entered.promise, release: gate.release, events };
}

for (const startup of [true, false]) test("saved async activation leaves Core, later packages and refresh available during " + (startup ? "startup" : "opt-in"), async t => {
	const f = paused(t);
	f.add("b-other");
	const otherReady = latch();
	f.deps.onChange = () => {
		if (f.host.list().some(pkg => pkg.id === "b-other" && pkg.status === "active")) otherReady.release();
	};
	fs.writeFileSync(f.state, JSON.stringify({ version: 1, enabled: { "a-slow": true, "b-other": true }, communityEnabled: startup }));
	await f.host.initialize({ backgroundCommunity: true });
	if (!startup) await f.host.setCommunityEnabled(true, { background: true });
	await beforeRelease(f.entered);
	const duplicate = f.host.setEnabled("a-slow", true);
	try {
		await assert.rejects(f.host.call("a-slow", "proof"), /unavailable/);
		assert.throws(() => f.host.asset("a-slow", ["main.js"]), /unavailable/);
		await beforeRelease(Promise.all([f.host.setEnabled("official", true), f.host.refresh(), otherReady.promise]));
		assert.equal(await f.host.call("official", "proof"), "official");
		assert.equal(await f.host.call("b-other", "proof"), "b-other");
		assert.equal(f.started.filter(id => id === "a-slow").length, 1);
		assert.equal(f.context().signal.aborted, false);
	} finally { f.release(); await duplicate; }
	assert.equal(await f.host.call("a-slow", "proof"), "a-slow");
});

test("a queued restore skips intervening manual failure and disable, without retrying the failed backend", async t => {
	const f = paused(t);
	f.add("b-fail", "exports.activate = () => { throw Error('activation refused'); };");
	f.add("c-off");
	fs.writeFileSync(f.state, JSON.stringify({ version: 1, enabled: { "a-slow": true, "b-fail": true, "c-off": true }, communityEnabled: true }));
	await f.host.initialize({ backgroundCommunity: true });
	await beforeRelease(f.entered);
	try {
		await beforeRelease(Promise.all([f.host.setEnabled("b-fail", true), f.host.setEnabled("c-off", false)]));
	} finally { f.release(); }
	await f.host.initialize();
	assert.deepEqual(f.started, ["a-slow", "b-fail"]);
	assert.match(f.host.list().find(pkg => pkg.id === "b-fail")!.error!, /activation refused/);
	assert.equal(f.host.list().find(pkg => pkg.id === "c-off")!.enabled, false);
});

test("Core disable acknowledges its cleanup while another package can start independently", async t => {
	const f = fixture(t, ["official", "other"]);
	const cleaning = latch(), gate = latch();
	Object.assign(f.hooks, { cleaning: cleaning.release, hold: gate.promise });
	f.add("official", "exports.activate = ctx => async () => { ctx.learning.cleaning(); await ctx.learning.hold; };");
	f.add("other");
	await f.host.initialize();
	await f.host.setEnabled("official", true);
	let acknowledged = false;
	const stopped = f.host.setEnabled("official", false, { background: true }).then(() => { acknowledged = true; });
	try {
		await beforeRelease(cleaning.promise);
		await beforeRelease(f.host.setEnabled("other", true));
		assert.equal(acknowledged, false);
		assert.equal(await f.host.call("other", "proof"), "other");
	} finally { gate.release(); await stopped; }
	assert.equal(acknowledged, true);
});

for (const core of [false, true]) test("timed-out " + (core ? "Core" : "community") + " activation cannot publish late or overwrite a successor", async t => {
	const f = paused(t, core);
	f.deps.activationTimeoutMs = 30;
	await f.host.initialize();
	try {
		await beforeRelease(f.host.setEnabled("a-slow", true));
		const info = f.host.list().find(pkg => pkg.id === "a-slow")!;
		assert.equal(info.status, "error");
		assert.match(info.error!, /timed out/);
		assert.equal(f.context().signal.aborted, true);
		assert.throws(() => f.context().handle("new", () => 1), /no longer active/);
		await assert.rejects(f.host.call("a-slow", "proof"), /unavailable/);
		await assert.rejects(f.host.setEnabled("a-slow", true), /still stopping/);
		await beforeRelease(f.host.setEnabled("official", true));
		assert.equal(await f.host.call("official", "proof"), "official");
	} finally { f.release(); }
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(f.events, ["registered cleanup", "refused", "returned cleanup"]);
	assert.equal(f.started.filter(id => id === "a-slow").length, 1);
	delete f.hooks.enter;
	await f.host.setEnabled("a-slow", true);
	assert.equal(await f.host.call("a-slow", "proof"), "a-slow");
	await assert.rejects(f.host.call("a-slow", "late"), /Unknown plugin operation/);
});

test("a fresh opt-in after timeout waits for late cleanup, then admits exactly one successor", async t => {
	const f = paused(t);
	f.deps.activationTimeoutMs = 30;
	await f.host.initialize();
	const active = latch();
	f.deps.onChange = () => {
		if (f.host.list().some(pkg => pkg.id === "a-slow" && pkg.status === "active")) active.release();
	};
	try {
		await f.host.setEnabled("a-slow", true);
		assert.match(f.host.list().find(pkg => pkg.id === "a-slow")!.error!, /timed out/);
		await f.host.setCommunityEnabled(false);
		await f.host.setCommunityEnabled(true);
		assert.deepEqual(f.started, ["a-slow"]);
		delete f.hooks.enter;
	} finally { f.release(); }
	await beforeRelease(active.promise);
	assert.deepEqual(f.events, ["registered cleanup", "refused", "returned cleanup"]);
	assert.deepEqual(f.started, ["a-slow", "a-slow"]);
	assert.equal(await f.host.call("a-slow", "proof"), "a-slow");
});

for (const core of [false, true]) test("disable supersedes an expired " + (core ? "Core" : "community") + " activation even if it later rejects", async t => {
	const f = paused(t, core);
	const late = latch();
	f.hooks.hold = late.promise.then(() => { throw Error("aborted backend"); });
	f.deps.activationTimeoutMs = 30;
	await f.host.initialize();
	const info = () => f.host.list().find(pkg => pkg.id === "a-slow")!;
	try {
		await f.host.setEnabled("a-slow", true);
		assert.match(info().error!, /timed out/);
		if (!core) {
			await f.host.setCommunityEnabled(false);
			await f.host.setCommunityEnabled(true);
		}
		await f.host.setEnabled("a-slow", false);
		assert.equal(info().enabled, false);
		assert.equal(info().status, "disabled");
	} finally { late.release(); f.release(); }
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(info().status, "disabled");
	assert.equal(info().error, undefined);
	assert.deepEqual(f.started, ["a-slow"]);
});

test("a new opt-in during failed activation cleanup supersedes the old failure", async t => {
	const f = fixture(t);
	const cleaning = latch(), hold = latch(), active = latch();
	f.add("sample", `
		exports.activate = ctx => {
			const hooks = ctx.learning;
			if (hooks.first) {
				hooks.first = false;
				ctx.cleanup(() => { hooks.cleaning(); return hooks.hold; });
				throw Error('fixture startup failure');
			}
			ctx.handle("proof", () => "ok");
		};
	`);
	Object.assign(f.hooks, { first: true, cleaning: cleaning.release, hold: hold.promise });
	await f.host.initialize();
	await f.host.setCommunityEnabled(true);
	f.deps.onChange = () => {
		if (f.host.list().some(pkg => pkg.id === "sample" && pkg.status === "active")) active.release();
	};
	const start = f.host.setEnabled("sample", true);
	try {
		await beforeRelease(cleaning.promise);
		await f.host.setCommunityEnabled(false, { background: true });
		await f.host.setCommunityEnabled(true);
		assert.deepEqual(f.started, ["sample"]);
	} finally { hold.release(); await start; }
	await beforeRelease(active.promise);
	assert.equal(await f.host.call("sample", "proof"), "ok");
	assert.deepEqual(f.started, ["sample", "sample"]);
});

test("a refresh during activation keeps the old asset revision and the restart warning", async t => {
	const f = paused(t);
	await f.host.initialize();
	const starting = f.host.setEnabled("a-slow", true);
	await beforeRelease(f.entered);
	try {
		fs.writeFileSync(path.join(f.code, "assets", "proof.txt"), "replacement");
		await beforeRelease(f.host.refresh());
	} finally { f.release(); await starting; }
	assert.match(f.host.list().find(pkg => pkg.id === "a-slow")!.error!, /Restart required/);
	assert.equal(Buffer.from(f.host.asset("a-slow", ["assets", "proof.txt"]).bytes).toString(), "first build");
	await f.host.setEnabled("a-slow", false);
	await f.host.setEnabled("a-slow", true);
	assert.equal(f.host.list().find(pkg => pkg.id === "a-slow")!.status, "error");
});

test("individual disable and disposal revoke a non-cooperative pending backend without waiting for its result", async t => {
	const f = paused(t);
	await f.host.initialize();
	const starting = f.host.setEnabled("a-slow", true);
	await beforeRelease(f.entered);
	try {
		await beforeRelease(Promise.all([starting, f.host.setEnabled("a-slow", false)]));
		assert.equal(f.context().signal.aborted, true);
		await assert.rejects(f.host.setEnabled("a-slow", true), /still stopping/);
		await beforeRelease(f.host.dispose());
	} finally { f.release(); }
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(f.events, ["registered cleanup", "refused", "returned cleanup"]);
});
