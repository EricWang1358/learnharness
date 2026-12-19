import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { addQuickCatalog, afterExtract, writeQuickPack } from "../scripts/dsh-quick-pack.mjs";
import format from "../electron/dsh-quick-files.cjs";
import worker from "../electron/dsh-quick-worker.cjs";
import update from "../electron/dsh-quick-update.cjs";

const { EXE, ASAR, CATALOG, SERVER, BLOCK, hash, inventory, safeName } = format;
const read = (root, name) => fs.readFileSync(path.join(root, name));
const write = (root, name, data) => {
	const file = path.join(root, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, data);
};

function fixture(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "lh-quick-")));
	t.after(() => {
		assert.equal(fs.realpathSync.native(base), base);
		fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
	});
	const current = path.join(base, "旧版本 DSH");
	const target = path.join(base, "target");
	const pristine = path.join(base, "electron-blocks.json");
	const exe = Buffer.alloc(3 * BLOCK, 17);
	write(base, "electron.exe", exe);
	afterExtract({ appOutDir: base, packager: { config: { nsis: { include: path.join(base, "payload.nsh") } } } });
	const build = (root, version) => {
		const source = new Map([
			[ASAR, "shell " + version], ["resources/elevate.exe", "inert"],
			[SERVER + "standalone/server.js", "app " + version], [SERVER + ".lh-ready", hash(version)],
			[SERVER + "standalone/.next/BUILD_ID", version],
			[SERVER + "standalone/.next/server/chunk-" + version, "fragment"],
			[SERVER + "standalone/.next/static/common.js", "reusable"],
			[SERVER + "standalone/node_modules/next/index.js", "dependency"],
			[SERVER + "standalone/.next/node_modules/alias/index.js", "dependency"],
			[SERVER + "standalone/public/asset", "static"],
			[SERVER + "dsh/node.exe", "standalone node"], [SERVER + "dsh/worker.ts", "worker " + version],
			[SERVER + "dsh/node_modules/engine/index.js", "DSH"],
		]);
		const bin = Buffer.from(exe);
		bin.write(version, BLOCK + 12);
		source.set(EXE, bin);
		for (const [name, data] of source) write(root, name, data);
		const config = { extraMetadata: { version }, extraResources: [], electronVersion: "44.0.0" };
		const staging = path.join(base, "staging-" + version);
		fs.mkdirSync(staging);
		addQuickCatalog(path.join(root, SERVER), staging, config);
		fs.copyFileSync(config.extraResources[0].from, path.join(root, CATALOG));
		return config.extraMetadata.dshQuick;
	};
	const local = build(current, "1.0.5");
	const next = build(target, "1.0.9");
	const { descriptor, name } = writeQuickPack(target, pristine, next, base);
	const stage = fs.mkdtempSync(path.join(current, "resources", ".dsh-quick-"));
	const pack = read(base, name);
	const info = { version: next.version, dshQuick: descriptor };
	const request = async (url, { headers }) => {
		assert.equal(url, "https://github.com/EricWang1358/learnharness/releases/download/dsh-1.0.9/" + name);
		const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
		return new Response(pack.subarray(Number(a), Number(b) + 1), { status: 206, headers: {
			"content-range": "bytes " + a + "-" + b + "/" + pack.length,
		} });
	};
	const download = (get = request, progress = () => {}) =>
		update.downloadParts(stage, local, info, get, new AbortController().signal, progress);
	const prepare = () => worker.prepare(current, stage, local, info.version, descriptor);
	return { base, current, target, local, next, stage, pack, descriptor, prepare, download, request };
}

test("skipping releases downloads only changed application groups and reuses installed DSH and Node", async t => {
	const f = fixture(t);
	const { local, descriptor, current, target } = f;
	assert.equal(local.runtime, descriptor.runtime);
	const offer = update.offer(local, descriptor);
	assert.ok(offer.quick && offer.quickSize < f.pack.length);
	const unchanged = ["dsh/node.exe", "dsh/node_modules/engine/index.js", "standalone/node_modules/next/index.js",
		"standalone/.next/node_modules/alias/index.js", "standalone/.next/static/common.js"].map(name => SERVER + name);
	const ids = () => unchanged.map(name => fs.statSync(path.join(current, name), { bigint: true }).ino);
	const before = ids();
	let transfer;
	await f.download(f.request, p => { transfer = p; });
	assert.equal(transfer.transferred, offer.quickSize);
	assert.equal(fs.existsSync(path.join(f.stage, "2.br")), false);
	assert.equal(fs.existsSync(path.join(f.stage, "3.br")), false);
	const cache = SERVER + "standalone/.next/server/route-cache/one";
	write(current, cache, "local cache");
	const plan = f.prepare();
	assert.deepEqual(read(current, ASAR), Buffer.from("shell 1.0.5"));
	assert.ok(plan.files.every(f => !unchanged.includes(f.name)));
	let opened = 0;
	assert.equal(await worker.finishUpdate(plan, async (_, rollback) => {
		assert.equal(rollback, false);
		opened++;
		assert.deepEqual(read(current, EXE), read(target, EXE));
		for (const item of plan.files) {
			if (item.to) assert.deepEqual(read(current, item.name), read(target, item.name));
			else assert.equal(fs.existsSync(path.join(current, item.name)), false);
		}
	}), true);
	assert.equal(opened, 1);
	assert.deepEqual(ids(), before);
	assert.equal(read(current, cache).toString(), "local cache");
	await worker.cleanup(f.stage);
	assert.ok(!fs.existsSync(f.stage));
});

test("a failed first window restores old files, deleted chunks and the original shell before restart", async t => {
	const f = fixture(t);
	await f.download(async () => new Response(f.pack));
	const plan = f.prepare();
	const starts = [];
	const checkOld = () => {
		for (const entry of plan.files) {
			if (entry.from) assert.equal(hash(read(f.current, entry.name)), entry.from);
			else assert.equal(fs.existsSync(path.join(f.current, entry.name)), false);
		}
	};
	const completed = await worker.finishUpdate(plan, async (_, rollback) => {
		starts.push(rollback);
		if (!rollback) throw new Error("Window never loaded");
		checkOld();
	});
	assert.ok(completed);
	assert.deepEqual(starts, [false, true]);
	checkOld();
	await worker.cleanup(f.stage);
});

test("a failed file replacement midway restores every already moved file before reopening the old desktop", async t => {
	const f = fixture(t);
	await f.download();
	const plan = f.prepare();
	const rename = fs.renameSync;
	let injected = false;
	t.mock.method(fs, "renameSync", (from, to) => {
		if (!injected && to === path.join(f.current, CATALOG) && from.endsWith(".new")) {
			assert.equal(fs.existsSync(path.join(f.current, EXE)), false);
			assert.deepEqual(read(f.current, ASAR), read(f.target, ASAR));
			injected = true;
			throw Object.assign(new Error("Disk unavailable"), { code: "EIO" });
		}
		return rename(from, to);
	});
	const launches = [];
	assert.equal(await worker.finishUpdate(plan, async (_, rollback) => {
		launches.push(rollback);
		for (const file of plan.files) {
			if (file.from) assert.equal(hash(read(f.current, file.name)), file.from);
			else assert.equal(fs.existsSync(path.join(f.current, file.name)), false);
		}
	}), true);
	assert.ok(injected);
	assert.deepEqual(launches, [true]);
	await worker.cleanup(f.stage);
});

test("an unconfirmed but live replacement retains its backups without overwriting a running version", async t => {
	const f = fixture(t);
	await f.download();
	const plan = f.prepare();
	assert.equal(await worker.finishUpdate(plan, async () => {
		throw Object.assign(new Error("unconfirmed"), { code: "DSH_QUICK_RECOVERY" });
	}), false);
	assert.deepEqual(read(f.current, EXE), read(f.target, EXE));
	assert.equal(hash(read(f.stage, "0.old")), plan.files[0].from);
});

test("a fresh check after rollback offers regular installation only for that failed version", t => {
	const f = fixture(t);
	const flow = update.createQuickUpdater({ local: f.local, rolledBack: f.next.version });
	assert.deepEqual(flow.offer({ version: f.next.version, dshQuick: f.descriptor }),
		{ fallback: "DSH_QUICK_ROLLBACK", failed: "install" });
	assert.equal(flow.offer({ version: "1.0.10", dshQuick: f.descriptor }).quick, true);
	const bad = structuredClone(f.descriptor);
	delete bad.parts[1].content;
	assert.equal(update.offer(f.local, bad).fallback, "DSH_QUICK_INVALID");
});

test("runtime changes, damaged installations and mismatched archives cannot be applied", async t => {
	const f = fixture(t);
	const { current, local, descriptor } = f;
	assert.equal(update.offer(local, { ...descriptor, runtime: hash("new dependencies") }).fallback, "DSH_QUICK_RUNTIME");
	assert.equal(update.offer(local, { ...descriptor, size: 0 }).fallback, "DSH_QUICK_INVALID");
	assert.deepEqual(update.offer(local, null), {});
	assert.notEqual(inventory(path.join(current, SERVER), "other electron").runtime, local.runtime);
	await f.download();
	write(current, SERVER + "dsh/node_modules/engine/index.js", "tampered");
	assert.throws(f.prepare, { code: "DSH_QUICK_LOCAL" });
	assert.equal(read(current, ASAR).toString(), "shell 1.0.5");
});

test("changed prepared files and an unexpected concurrent writer leave the running app alone", async t => {
	const f = fixture(t);
	await f.download();
	const plan = f.prepare();
	const fresh = plan.files.find(x => !x.from);
	write(f.current, fresh.name, "new owner");
	assert.throws(() => worker.verify(plan), { code: "DSH_QUICK_LOCAL" });
	fs.unlinkSync(path.join(f.current, fresh.name));
	write(f.stage, "0.new", "tampered");
	await assert.rejects(worker.activate(plan, () => assert.fail("no launch")), { code: "DSH_QUICK_INVALID" });
	assert.equal(read(f.current, ASAR).toString(), "shell 1.0.5");
});

test("bad range replies and corrupted complete responses never reach preparation", async t => {
	const f = fixture(t);
	await assert.rejects(f.download(async () => new Response(f.pack, { status: 206 })), { code: "DSH_QUICK_INVALID" });
	const bad = Buffer.from(f.pack);
	bad[0] ^= 1;
	await assert.rejects(f.download(async () => new Response(bad)), { code: "DSH_QUICK_INVALID" });
	assert.deepEqual(fs.readdirSync(f.stage), []);
	assert.equal(read(f.current, ASAR).toString(), "shell 1.0.5");
});

test("no update can traverse a junction or overwrite an unowned local file", async t => {
	for (const path of ["/absolute", "../escaped", "C:/a", "dsh\\test", "a/.. /b", "con.txt", "name:extra", "a//file"]) {
		assert.throws(() => safeName(path));
	}
	const f = fixture(t);
	await f.download();
	const sub = path.join(f.current, SERVER, "standalone", "public");
	const other = path.join(f.base, "other");
	fs.renameSync(sub, other);
	fs.symlinkSync(other, sub, process.platform === "win32" ? "junction" : "dir");
	assert.throws(f.prepare);
	assert.equal(read(other, "asset").toString(), "static");
});
