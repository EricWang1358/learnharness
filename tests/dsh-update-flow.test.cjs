const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { createDshUpdateFlow } = require("../electron/dsh-update-flow.cjs");
const { createUpdater, installerName } = require("../electron/dsh-windows-updates.cjs");

const body = "a harmless installer fixture";
const sha512 = createHash("sha512").update(body).digest("base64");
function manifest(version) {
	const path = installerName(version);
	return { version, path, sha512, files: [{ url: path, size: body.length, sha512 }] };
}

async function fixture(t, real = false) {
	const dir = await mkdtemp(join(tmpdir(), "lh-consent-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
	const info = manifest("1.0.2");
	const pending = join(dir, "cache", "pending");
	await mkdir(pending, { recursive: true });
	const file = join(pending, info.path);
	const appUpdateConfigPath = join(dir, "app-update.yml");
	await writeFile(appUpdateConfigPath, "updaterCacheDirName: cache\n");
	const updater = real ? createUpdater({
		version: "1.0.1", isPackaged: true, userDataPath: dir, baseCachePath: dir,
		appUpdateConfigPath, whenReady: async () => {}, onQuit: () => assert.fail("no quit handler"),
	}) : new EventEmitter();
	const calls = { checks: 0, downloads: 0, installs: 0 };
	if (real) {
		updater.logger = null;
		(await updater.clientPromise).httpRequest = async () => {
			calls.checks++;
			return JSON.stringify(info);
		};
	} else {
		updater.checkForUpdates = async () => {
			calls.checks++;
			return { isUpdateAvailable: true, updateInfo: info };
		};
		updater.installerPath = file;
	}
	let transfer;
	updater.downloadUpdate = token => {
		calls.downloads++;
		return new Promise((resolve, reject) => { transfer = { token, resolve, reject }; });
	};
	const states = [];
	const flow = createDshUpdateFlow(updater, (status, version, progress, details) =>
		states.push({ status, version, progress, ...details }), () => {}, () => calls.installs++);
	return { updater, flow, file, pending, info, calls, states, latest: () => states.at(-1), active: () => transfer };
}

test("real DSH checks never download; verified pending installers survive a restart without a download", async t => {
	const f = await fixture(t, true);
	await f.flow.check();
	assert.equal(f.latest().status, "available");
	assert.equal(f.latest().fullSize, body.length);
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.calls.installs, 0);
	await writeFile(join(f.pending, "update-info.json"), JSON.stringify({ fileName: f.info.path, sha512 }));
	await writeFile(f.file, body.toUpperCase());
	await f.flow.check();
	assert.equal(f.latest().status, "available", "same size but incorrect digest");
	await writeFile(f.file, body);
	await f.flow.check();
	assert.equal(f.latest().status, "downloaded");
	assert.equal(f.updater.installerPath, f.file);
	assert.equal(f.updater.downloadedUpdateHelper.downloadedFileInfo.sha512, sha512);
	assert.equal(f.updater.autoInstallOnAppQuit, false);
	assert.equal(f.updater.quitHandlerAdded, false);
	await f.flow.check();
	assert.deepEqual(f.calls, { checks: 3, downloads: 0, installs: 0 });
	const ticket = f.latest().ticket;
	await Promise.all([f.flow.installReady(ticket), f.flow.installReady(ticket)]);
	assert.equal(f.calls.installs, 1);
});

test("a changed in-memory NSIS cache is revalidated on the next explicit retry", async t => {
	const f = await fixture(t, true);
	await writeFile(join(f.pending, "update-info.json"), JSON.stringify({ fileName: f.info.path, sha512 }));
	await writeFile(f.file, body);
	await f.flow.check();
	assert.equal(f.latest().status, "downloaded");
	await writeFile(f.file, body.toUpperCase());
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.latest().failed, "install");
	assert.equal(f.calls.installs, 0);
	await f.flow.check();
	assert.equal(f.latest().status, "available");
	// Exercise the pinned NSIS helper and its normal cache validation. Only
	// the transport is fake. Without invalidation it reuses the corrupt file.
	delete f.updater.downloadUpdate;
	f.updater.disableDifferentialDownload = true;
	f.updater.httpExecutor = {
		async download(url, target) {
			assert.equal(url.pathname.split("/").at(-1), f.info.path);
			f.calls.downloads++;
			await writeFile(target, body);
		},
	};
	await f.flow.download(f.latest().ticket);
	assert.equal(f.calls.downloads, 1);
	assert.equal(f.latest().status, "downloaded");
	assert.equal(f.calls.installs, 0);
	assert.equal(f.updater.quitHandlerAdded, false);
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.calls.installs, 1);
});

test("cancelling while NSIS is getting blockmaps cannot start a full transfer", async t => {
	const f = await fixture(t, true);
	delete f.updater.downloadUpdate;
	const { ElectronHttpExecutor } = require("electron-updater/out/electronHttpExecutor");
	const executor = f.updater.httpExecutor = new ElectronHttpExecutor();
	let started;
	const blockmap = new Promise(resolve => { started = resolve; });
	executor.downloadToBuffer = async (url, { cancellationToken }) => {
		assert.ok(url.pathname.endsWith(".blockmap"));
		return cancellationToken.createPromise(() => started());
	};
	executor.doDownload = (_url, task) => {
		f.calls.downloads++;
		task.callback(new Error("No external transport allowed"));
	};
	f.updater.on("error", () => {});
	await f.flow.check();
	const download = f.flow.download(f.latest().ticket);
	await blockmap;
	f.flow.cancel(f.latest().ticket);
	await download;
	assert.equal(f.latest().status, "available");
	assert.equal(f.calls.downloads, 0);
	assert.equal(f.calls.installs, 0);
	assert.equal(f.updater.quitHandlerAdded, false);
});

test("new offers invalidate old clicks, download is single-flight and late cancelled results cannot install", async t => {
	const f = await fixture(t);
	await Promise.all([f.flow.check(), f.flow.check()]);
	const stale = f.latest().ticket;
	await f.flow.check();
	await f.flow.download(stale);
	assert.equal(f.calls.downloads, 0);
	const ticket = f.latest().ticket;
	const task = f.flow.download(ticket);
	await f.flow.download(ticket);
	await f.flow.check();
	assert.deepEqual(f.calls, { checks: 2, downloads: 1, installs: 0 });
	f.updater.emit("download-progress", { transferred: NaN });
	assert.equal(f.latest().progress, undefined);
	f.updater.emit("download-progress", { transferred: 4, total: 10, bytesPerSecond: 2 });
	assert.deepEqual(f.latest().progress, { transferred: 4, total: 10, bytesPerSecond: 2 });
	f.flow.cancel(stale);
	assert.equal(f.active().token.cancelled, false);
	f.flow.cancel(f.latest().ticket);
	assert.equal(f.active().token.cancelled, true);
	f.updater.emit("download-progress", { transferred: 10, total: 10 });
	f.updater.emit("update-downloaded", f.info);
	assert.equal(f.latest().status, "cancelling");
	f.active().resolve([f.file]);
	await task;
	assert.equal(f.latest().status, "available");
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.calls.installs, 0);
	const retry = f.flow.download(f.latest().ticket);
	f.active().reject(new Error("disk full"));
	await retry;
	assert.equal(f.latest().failed, "download");
	assert.ok(!JSON.stringify(f.states).includes("disk full"));
});

test("a lost or modified download cannot stop the classroom, and checking again is possible", async t => {
	const f = await fixture(t);
	for (const value of [undefined, body.toUpperCase()]) {
		await f.flow.check();
		const task = f.flow.download(f.latest().ticket);
		await writeFile(f.file, body);
		f.active().resolve([f.file]);
		await task;
		assert.equal(f.latest().status, "downloaded");
		assert.equal(f.calls.installs, 0);
		if (value) await writeFile(f.file, value);
		else await rm(f.file);
		await f.flow.installReady(f.latest().ticket);
		assert.equal(f.latest().failed, "install");
		assert.equal(f.calls.installs, 0);
	}
});

test("cancel rejection allows a fresh token, rechecking still needs explicit download and install", async t => {
	const f = await fixture(t);
	await f.flow.check();
	const pending = f.flow.download(f.latest().ticket);
	const first = f.active();
	f.flow.cancel(f.latest().ticket);
	first.reject(new Error("cancelled"));
	await pending;
	assert.equal(f.latest().status, "available");
	const download = f.flow.download(f.latest().ticket);
	assert.notEqual(f.active().token, first.token);
	await writeFile(f.file, body);
	f.active().resolve([f.file]);
	await download;
	assert.equal(f.latest().status, "downloaded");
	assert.equal(f.calls.installs, 0);
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.calls.installs, 1);
});
