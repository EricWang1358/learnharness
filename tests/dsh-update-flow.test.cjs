const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { gzipSync } = require("node:zlib");
const { mkdtemp, mkdir, writeFile, rm, readdir } = require("node:fs/promises");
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

async function fixture(t, real = false, quick, request, prepareClose) {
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
		states.push({ status, version, progress, ...details }), () => {}, () => calls.installs++, quick, request, prepareClose);
	return { updater, flow, file, pending, info, calls, states, latest: () => states.at(-1), active: () => transfer };
}

test("an unsaved editor blocks quick restart before reservation and arm, preserving the download", async t => {
	const actions = [];
	let ready = false;
	const quick = {
		offer: () => ({ quick: true, quickSize: 12 }),
		prepare: async () => ({ verify: async () => actions.push("verify"), arm: async () => actions.push("arm"), dispose() {} }),
		idle: async () => { actions.push("reserve"); return true; }, quit: () => actions.push("quit"),
	};
	const f = await fixture(t, true, quick, undefined, async () => { actions.push("save"); return ready; });
	await f.flow.check(); await f.flow.download(f.latest().ticket);
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.latest().status, "downloaded");
	assert.deepEqual(actions, ["save"]);
	ready = true;
	await f.flow.installReady(f.latest().ticket);
	assert.deepEqual(actions.slice(1), ["save", "verify", "reserve", "arm", "quit"]);
});

test("full installer stays downloaded when a draft blocks restart and is rechecked on retry", async t => {
	let ready = false;
	const f = await fixture(t, true, undefined, undefined, async () => ready);
	await writeFile(join(f.pending, "update-info.json"), JSON.stringify({ fileName: f.info.path, sha512 }));
	await writeFile(f.file, body);
	await f.flow.check();
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.latest().status, "downloaded");
	assert.equal(f.calls.installs, 0);
	ready = true;
	await writeFile(f.file, body.toUpperCase());
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.latest().failed, "install");
	assert.equal(f.calls.installs, 0);
});

for (const quickRoute of [true, false]) {
	test(`${quickRoute ? "quick" : "full"} restart cannot use stale editor approval after verification or reservation`, async t => {
		const actions = [];
		let active = false, staleAt = "verify";
		const quick = {
			offer: () => ({ quick: true, quickSize: 12 }),
			prepare: async () => ({
				async verify() {
					actions.push("verify");
					if (staleAt === "verify") active = false;
				},
				async arm() { actions.push("arm"); }, dispose() { assert.fail("retain the staged update"); },
			}),
			async idle() {
				actions.push("reserve");
				if (staleAt === "reserve") active = false;
				return true;
			},
			quit: () => actions.push("quit"),
		};
		const f = await fixture(t, true, quick, undefined, async () => {
			assert.equal(active, false);
			actions.push("save");
			active = true;
			return {
				current() {
					if (!quickRoute && staleAt === "verify") queueMicrotask(() => { active = false; });
					return active;
				},
				release() { actions.push("release"); active = false; },
			};
		});
		if (!quickRoute) {
			await writeFile(join(f.pending, "update-info.json"), JSON.stringify({ fileName: f.info.path, sha512 }));
			await writeFile(f.file, body);
		}
		await f.flow.check();
		if (quickRoute) await f.flow.download(f.latest().ticket);
		const beforeReservation = quickRoute ? ["save", "verify"] : ["save"];
		await f.flow.installReady(f.latest().ticket);
		assert.deepEqual(actions.splice(0), [...beforeReservation, "release"]);
		assert.equal(f.latest().status, "downloaded");
		staleAt = "reserve";
		const ticket = f.latest().ticket;
		await f.flow.installReady(ticket);
		assert.equal(f.latest().status, "downloaded");
		assert.equal(f.calls.installs, 0);
		assert.deepEqual(actions.splice(0), [...beforeReservation, "reserve", "release"]);
		staleAt = "";
		await f.flow.installReady(ticket);
		assert.deepEqual(actions, [], "a spent click cannot retry installation");
		await f.flow.installReady(f.latest().ticket);
		assert.deepEqual(actions, [...beforeReservation, "reserve", ...(quickRoute ? ["arm", "quit"] : []), "release"]);
		assert.equal(f.calls.installs, quickRoute ? 0 : 1);
	});
}

function blockmap(first, second, sizes = [10, body.length - 10]) {
	const checksums = [first.repeat(24), second.repeat(24)];
	return gzipSync(JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] }));
}

test("regular checks estimate only pinned blockmaps, reuse local metadata and preserve consent", async t => {
	const urls = [];
	const previous = blockmap("a", "b");
	const f = await fixture(t, true, undefined, async url => {
		urls.push(url);
		return new Response(url.includes("dsh-1.0.1/") ? previous : blockmap("a", "c"));
	});
	await f.flow.check();
	assert.deepEqual(urls, [], "no base installer");
	const stale = f.latest().ticket;
	const cache = join(f.pending, "..");
	await writeFile(join(cache, "installer.exe"), body);
	await f.flow.check();
	assert.deepEqual(urls.sort(), ["1.0.1", "1.0.2"].map(version =>
		`${require("../dsh-windows.json").homepage}/releases/download/dsh-${version}/${installerName(version)}.blockmap`));
	assert.equal(f.latest().estimatedDownloadSize, body.length - 10);
	assert.deepEqual(await readdir(f.pending), []);
	assert.deepEqual((await readdir(cache)).sort(), ["installer.exe", "pending"]);
	await writeFile(join(cache, "current.blockmap"), previous);
	await f.flow.check();
	assert.equal(urls.length, 3);
	assert.equal(urls[2], urls[1]);
	assert.equal(f.latest().estimatedDownloadSize, body.length - 10);
	await f.flow.download(stale);
	assert.equal(f.calls.downloads, 0);
	const transfer = f.flow.download(f.latest().ticket);
	assert.equal(f.latest().estimatedDownloadSize, undefined);
	f.flow.cancel(f.latest().ticket);
	f.active().resolve([]);
	await transfer;
	assert.equal(f.calls.downloads, 1);
	assert.equal(f.latest().status, "available");
	f.updater.disableDifferentialDownload = true;
	await f.flow.check();
	assert.equal(f.latest().estimatedDownloadSize, undefined);
	assert.equal(urls.length, 3);
});

test("a runtime mismatch or invalid quick descriptor still offers the regular estimate", async t => {
	let fallback = "DSH_QUICK_RUNTIME";
	const quick = { offer: () => ({ fallback }) };
	const f = await fixture(t, true, quick, async () => new Response(blockmap("a", "c")));
	await writeFile(join(f.pending, "..", "installer.exe"), body);
	await writeFile(join(f.pending, "..", "current.blockmap"), blockmap("a", "b"));
	for (fallback of ["DSH_QUICK_RUNTIME", "DSH_QUICK_INVALID", "DSH_QUICK_ROLLBACK"]) {
		await f.flow.check();
		assert.equal(f.latest().status, "available");
		assert.equal(f.latest().fallback, fallback);
		assert.equal(f.latest().estimatedDownloadSize, body.length - 10);
		assert.equal(f.latest().requiresConfirmation, true);
	}
	assert.equal(f.calls.downloads, 0);
});

test("unusable, oversized and full-download plans still allow a regular offer", async t => {
	let data;
	const f = await fixture(t, true, undefined, async () => new Response(data));
	await writeFile(join(f.pending, "..", "installer.exe"), body);
	await writeFile(join(f.pending, "..", "current.blockmap"), blockmap("a", "b"));
	for (data of ["bad gzip", Buffer.alloc(2 ** 21 + 1), gzipSync(Buffer.alloc(2 ** 23 + 1)),
		blockmap("a", "c", [1, 1]), blockmap("a", "c", [-1, body.length + 1]),
		blockmap("a", "c", [body.length]), blockmap("x", "y"), blockmap("a", "b")]) {
		await f.flow.check();
		assert.equal(f.latest().status, "available");
		assert.equal(f.latest().estimatedDownloadSize, undefined);
		assert.equal(f.latest().fullSize, body.length);
	}
	assert.equal(f.calls.downloads, 0);
});

test("unexpected metadata URLs and request errors never reach the offer", async t => {
	let requests = 0;
	const f = await fixture(t, true, undefined, async () => {
		requests++;
		throw new Error("private network details");
	});
	await writeFile(join(f.pending, "..", "installer.exe"), body);
	await f.flow.check();
	assert.ok(requests > 0);
	assert.equal(f.latest().status, "available");
	assert.doesNotMatch(JSON.stringify(f.states), /private network details/);
	requests = 0;
	const provider = await f.updater.clientPromise;
	provider.getBlockMapFiles = url => [url, url];
	await f.flow.check();
	assert.equal(requests, 0);
	assert.equal(f.latest().status, "available");
	assert.equal(f.latest().estimatedDownloadSize, undefined);
});

test("a stalled metadata request cannot keep checking open or consume a download ticket", async t => {
	const started = Promise.withResolvers();
	const f = await fixture(t, true, undefined, (_url, { signal }) => {
		started.resolve(signal);
		return new Promise(() => {});
	});
	await writeFile(join(f.pending, "..", "installer.exe"), body);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const checking = f.flow.check();
	const signal = await started.promise;
	assert.equal(f.latest().status, "checking");
	const { ticket } = f.latest();
	await Promise.all([f.flow.check(), f.flow.download(ticket)]);
	t.mock.timers.tick(5000);
	await checking;
	assert.ok(signal.aborted);
	assert.equal(f.latest().ticket, ticket);
	assert.equal(f.latest().status, "available");
	assert.equal(f.latest().estimatedDownloadSize, undefined);
	assert.deepEqual(f.calls, { checks: 1, downloads: 0, installs: 0 });
});

test("the existing provider returns version-bound plain highlights without fetching notes or downloading", async t => {
	const f = await fixture(t, true);
	const notes = { version: f.info.version, zh: ["从知识点开练"], en: ["Practice directly from a topic"] };
	f.info.dshHighlights = { ...notes, extra: "not sent to the UI" };
	await f.flow.check();
	assert.equal(f.latest().status, "available");
	assert.deepEqual(f.latest().highlights, notes);
	assert.deepEqual(f.calls, { checks: 1, downloads: 0, installs: 0 });
	for (const data of [undefined, { ...notes, version: "1.0.3" }, { ...notes, zh: ["<a>"] }]) {
		f.info.dshHighlights = data;
		await f.flow.check();
		assert.equal(f.states.at(-2).status, "checking");
		assert.equal(f.states.at(-2).highlights, undefined);
		assert.equal(f.latest().status, "available");
		assert.equal(f.latest().highlights, undefined);
	}
	assert.deepEqual(f.calls, { checks: 4, downloads: 0, installs: 0 });
});

test("a verified lightweight update cannot restart a busy classroom, and never implicitly runs NSIS", async t => {
	const actions = [];
	let idle = false;
	const quick = {
		offer: () => ({ quick: true, quickSize: 12 }),
		async prepare(_info, signal, progress, preparing) {
			assert.equal(signal.aborted, false);
			progress({ transferred: 4, total: 12 });
			preparing();
			return { verify: async () => actions.push("verify"), arm: async () => actions.push("arm") };
		},
		idle: async () => idle, quit: () => actions.push("quit"),
	};
	let maps = 0;
	const f = await fixture(t, true, quick, () => maps++);
	await writeFile(join(f.pending, "..", "installer.exe"), body);
	await f.flow.check();
	assert.equal(maps, 0);
	const ticket = f.latest().ticket;
	assert.equal(f.latest().quickSize, 12);
	await f.flow.download(ticket);
	assert.ok(f.states.some(s => s.preparing));
	assert.equal(f.latest().status, "downloaded");
	assert.deepEqual(actions, []);
	await f.flow.installReady(ticket);
	assert.deepEqual(actions, []);
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.latest().blocked, "busy");
	quick.idle = async () => { throw new Error("state unavailable"); };
	await f.flow.installReady(f.latest().ticket);
	assert.equal(f.latest().blocked, "unknown");
	assert.deepEqual(actions, ["verify", "verify"]);
	quick.idle = async () => (idle = true);
	const ready = f.latest().ticket;
	await Promise.all([f.flow.installReady(ready), f.flow.installReady(ready)]);
	assert.deepEqual(actions, ["verify", "verify", "verify", "arm", "quit"]);
	assert.equal(f.calls.downloads + f.calls.installs, 0);
});

test("a failed pre-restart check reports the installation stage and invalidates the previous ticket", async t => {
	let disposed = 0;
	const f = await fixture(t, false, {
		offer: () => ({ quick: true, quickSize: 12 }),
		prepare: async () => ({
			verify: async () => { throw Object.assign(new Error("changed"), { code: "DSH_QUICK_INVALID" }); },
			dispose: () => disposed++,
		}),
	});
	await f.flow.check();
	await f.flow.download(f.latest().ticket);
	const ticket = f.latest().ticket;
	await f.flow.installReady(ticket);
	assert.equal(disposed, 1);
	assert.equal(f.latest().failed, "install");
	assert.equal(f.latest().fallback, "DSH_QUICK_INVALID");
	assert.equal(f.latest().status, "available");
	await f.flow.installReady(ticket);
	await f.flow.download(ticket);
	assert.equal(f.calls.downloads + f.calls.installs, 0);
});

test("low space and changed files require explicit consent for regular installation", async t => {
	for (const code of ["ENOSPC", "DSH_QUICK_LOCAL"]) {
		const f = await fixture(t, false, {
			offer: () => ({ quick: true, quickSize: 12 }),
			prepare: async () => { throw Object.assign(new Error("private"), { code }); },
		});
		await f.flow.check();
		const ticket = f.latest().ticket;
		await f.flow.download(ticket);
		assert.equal(f.latest().fallback, code);
		assert.equal(f.latest().failed, "download");
		assert.ok(!f.latest().quick);
		await f.flow.download(ticket);
		assert.equal(f.calls.downloads, 0);
		const task = f.flow.download(f.latest().ticket);
		assert.equal(f.calls.downloads, 1);
		f.flow.cancel(f.latest().ticket);
		f.active().reject(new Error("cancelled"));
		await task;
		assert.equal(f.latest().status, "available");
		assert.equal(f.calls.installs, 0);
	}
});

test("cancelling while preparing drops a late result without offering a restart", async t => {
	let ready, disposed = false;
	const f = await fixture(t, false, {
		offer: () => ({ quick: true, quickSize: 12 }),
		prepare(_info, signal, _progress, preparing) {
			preparing();
			return new Promise(resolve => {
				ready = () => {
					assert.equal(signal.aborted, true);
					resolve({ dispose() { disposed = true; } });
				};
			});
		},
	});
	await f.flow.check();
	const active = f.flow.download(f.latest().ticket);
	f.flow.cancel(f.latest().ticket);
	ready();
	await active;
	assert.ok(disposed);
	assert.equal(f.latest().status, "available");
	assert.equal(f.latest().quick, true);
	assert.equal(f.calls.downloads + f.calls.installs, 0);
});

test("real DSH checks never download; verified pending installers survive a restart without a download", async t => {
	let maps = 0;
	const f = await fixture(t, true, undefined, () => maps++);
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
	await writeFile(join(f.pending, "..", "installer.exe"), body);
	await f.flow.check();
	assert.equal(maps, 0);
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

test("only known update codes cross IPC, including wrapped Chromium and HTTP errors", async t => {
	const f = await fixture(t, true);
	const provider = await f.updater.clientPromise;
	const { HttpError } = require("builder-util-runtime");
	const secret = "https://user:hidden@private.invalid/path?signature=hidden";
	for (const [error, code] of [
		[new Error("net::ERR_PROXY_CONNECTION_FAILED at " + secret), "ERR_PROXY_CONNECTION_FAILED"],
		[new Error("request error", { cause: Object.assign(new Error(secret), { code: "EAI_AGAIN" }) }), "EAI_AGAIN"],
		[new HttpError(429, secret), "HTTP 429"],
		[new HttpError(404, secret), "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"],
		[new Error("Request timed out"), "ETIMEDOUT"],
		[Object.assign(new Error(secret), { code: "ERR_HIDDEN_TOKEN" }), undefined],
		[new Error("net::ERR_PRIVATE_SECRET"), undefined],
	]) {
		provider.httpRequest = async () => { throw error; };
		await f.flow.check();
		assert.equal(f.latest().failed, "check");
		assert.equal(f.latest().errorCode, code);
	}
	for (const data of ["[hidden", JSON.stringify({ ...f.info, path: secret })]) {
		provider.httpRequest = async () => data;
		await f.flow.check();
		assert.equal(f.latest().errorCode, "ERR_UPDATER_INVALID_UPDATE_INFO");
	}
	provider.httpRequest = async () => JSON.stringify(f.info);
	await f.flow.check();
	assert.equal(f.latest().status, "available");
	assert.equal(f.latest().errorCode, undefined);
	assert.doesNotMatch(JSON.stringify(f.states), /hidden|private|signature/i);
	assert.equal(f.calls.downloads, 0);
});

test("file transfer errors and installer launch events keep their own stage and omit paths", async t => {
	const f = await fixture(t);
	for (const [error, code] of [
		[new Error('Cannot download "https://hidden.invalid?token=hidden", status 403: Forbidden'), "HTTP 403"],
		[Object.assign(new Error("hidden"), { code: "ENOSPC" }), "ENOSPC"],
	]) {
		await f.flow.check();
		const task = f.flow.download(f.latest().ticket);
		f.active().reject(error);
		await task;
		assert.equal(f.latest().failed, "download");
		assert.equal(f.latest().errorCode, code);
	}
	await f.flow.check();
	const download = f.flow.download(f.latest().ticket);
	await writeFile(f.file, body);
	f.active().resolve([f.file]);
	await download;
	await f.flow.installReady(f.latest().ticket);
	f.updater.emit("error", Object.assign(new Error("hidden"), { code: "EACCES" }));
	assert.equal(f.latest().failed, "install");
	assert.equal(f.latest().errorCode, "EACCES");
	assert.doesNotMatch(JSON.stringify(f.states), /hidden/);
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
		assert.equal(f.latest().errorCode, value ? "DSH_INSTALLER_INVALID" : "ENOENT");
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
