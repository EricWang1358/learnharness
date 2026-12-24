import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { createRequire } from "node:module";
import { configuration, mainChecks, mainConfiguration, releaseHighlights } from "../scripts/package-windows-dsh.mjs";

const require = createRequire(import.meta.url);
const { cleanInstalledCopy, createUpdater, feed, installerName, validateManifest } = require("../electron/dsh-windows-updates.cjs");
const release = require("../dsh-windows.json");
const url = "https://github.com/EricWang1358/learnharness/releases/latest/download/";
const sha512 = createHash("sha512").update("local test artifact").digest("base64");
function manifest(version) {
	const path = installerName(version);
	return { version, path, sha512, files: [{ url: path, size: 19, sha512 }] };
}

test("large DSH payload keeps every file and the critical runtime hashes in the NSIS checks", async t => {
	const { serverInclude } = await import("../scripts/dsh-installer-payload.mjs");
	const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { dirname, join } = await import("node:path");
	const server = await mkdtemp(join(tmpdir(), "lh-dsh-nsis-"));
	t.after(() => rm(server, { recursive: true, force: true }));
	const files = ["dsh/node.exe", "dsh/worker.ts", "standalone/server.js", "standalone/.next/BUILD_ID", "dsh/node_modules/pkg/index.js"];
	for (const name of files) {
		await mkdir(dirname(join(server, name)), { recursive: true });
		await writeFile(join(server, name), name);
	}
	const include = serverInclude(server, "lh-server-Xy09aa");
	assert.ok(include.includes("!define LH_SERVER_COUNT 5\n"));
	assert.ok(include.includes("!define LH_SERVER_KIB 20\n"));
	for (const name of files.slice(0, 4)) assert.ok(include.includes(createHash("sha256").update(name).digest("hex")));
	assert.throws(() => serverInclude(server, "../payload"), /Invalid installer stage/);
	await rm(join(server, "dsh/worker.ts"));
	assert.throws(() => serverInclude(server, "lh-server-Xy09aa"), { code: "ENOENT" });
});

test("DSH has its own Windows identity, installer and channel", () => {
	const config = configuration();
	assert.equal(config.extraMetadata.name, "learnharness-dsh");
	assert.deepEqual(config.extraMetadata.dshHighlights, releaseHighlights(release.version));
	assert.equal(config.appId, "io.github.ericwang1358.learnharness.dsh");
	assert.equal(config.win.artifactName, installerName(release.version));
	assert.equal(config.nsis.allowToChangeInstallationDirectory, true);
	assert.equal(config.nsis.deleteAppDataOnUninstall, false);
	assert.deepEqual(config.publish, [feed]);
	assert.equal(feed.url, url);
	assert.equal(feed.channel, "learnharness-dsh-win-x64");
});

test("release highlights are optional, bilingual, short and scoped to this version", () => {
	const { readHighlights } = require("../electron/dsh-highlights.cjs");
	const catalog = require("../scripts/dsh-release-highlights.json");
	for (const [version, entry] of Object.entries(catalog)) {
		assert.deepEqual(releaseHighlights(version), { version, ...entry });
	}
	const notes = releaseHighlights("1.0.7");
	assert.equal(notes.zh.length, 3);
	assert.equal(releaseHighlights("1.0.7-alpha.1"), undefined);
	assert.equal(releaseHighlights("1.0.6"), undefined);
	assert.equal(readHighlights(notes, "1.0.8"), undefined);
	for (const zh of [null, [], [1], [" "], ["a", "a", "b"], ["x".repeat(33)], ["a\nb"], ["https://example.org"], ["a","b","c","d"]]) {
		assert.equal(readHighlights({ version: "1.0.7", zh, en: Array.isArray(zh) ? zh.map((_, i) => String(i)) : [] }, "1.0.7"), undefined);
	}
	assert.equal(readHighlights({ ...notes, en: ["only one"] }, notes.version), undefined);
	assert.equal(mainConfiguration("example").extraMetadata.dshHighlights, undefined);
});

test("upgrades offer the installed highlights once per profile and version, fresh installs stay silent", async t => {
	const { takeHighlights } = require("../electron/dsh-highlights.cjs");
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const profile = await mkdtemp(join(tmpdir(), "lh-dsh-highlights-"));
	t.after(() => rm(profile, { recursive: true, force: true }));
	const notes = releaseHighlights("1.0.7");
	assert.equal(takeHighlights(profile, { ...notes, version: "../unsafe" }, true), null);
	assert.equal(takeHighlights(join(profile, "missing"), notes, true), null);
	assert.deepEqual(takeHighlights(profile, notes, true), notes);
	assert.equal(takeHighlights(profile, notes, true), null);
	const fresh = { ...notes, version: "1.0.8" };
	assert.equal(takeHighlights(profile, fresh, false), null);
	assert.equal(takeHighlights(profile, fresh, true), null);
	const next = { ...notes, version: "1.0.9" };
	assert.equal(takeHighlights(profile, next, true), next);
	assert.equal(takeHighlights(profile, notes, true), null);
});

test("only DSH classroom windows get the dedicated workspace controls", async () => {
	const preload = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");
	const calls = [], listeners = new Map();
	function surface(argv) {
		let result;
		runInNewContext(preload, {
			process: { platform: "win32", argv },
			require: () => ({
				contextBridge: { exposeInMainWorld: (_name, api) => { result = api; } },
				ipcRenderer: {
					invoke: async (...args) => { calls.push(args); },
					on: (channel, fn) => listeners.set(channel, fn),
					removeListener: (channel, fn) => { if (listeners.get(channel) === fn) listeners.delete(channel); },
				},
			}),
		});
		return result;
	}
	const ordinary = surface([]);
	const dsh = surface(["--lh-dsh-workspace"]);
	assert.deepEqual(Object.keys(dsh).filter(k => !Object.hasOwn(ordinary, k)).sort(),
		["appendDshDictation", "closeHtmlPreview", "hideDshNative", "onDshNativeClosed", "openDshNative", "openHtmlPreview", "openWorkspaceFolder", "pinDshDictation", "selectWorkspace"]);
	const stable = surface(["--lh-dsh-workspace", "--lh-dsh-release-updates"]);
	assert.deepEqual(Object.keys(stable).filter(k => !Object.hasOwn(dsh, k)).sort(), ["cancelUpdate", "downloadUpdate", "takeUpdateHighlights"]);
	await stable.takeUpdateHighlights("ignored");
	await stable.downloadUpdate(7);
	await stable.cancelUpdate(8);
	assert.deepEqual(calls.splice(0), [["lh:update:highlights"], ["lh:update:download", 7], ["lh:update:cancel", 8]]);
	await dsh.selectWorkspace("ignored");
	await dsh.openWorkspaceFolder("math", "DSHLearn");
	await dsh.openHtmlPreview("ticket", "demo.html", "<p>demo</p>");
	await dsh.closeHtmlPreview("ticket");
	await dsh.openDshNative("math");
	await dsh.pinDshDictation();
	await dsh.appendDshDictation("ticket", "draft");
	await dsh.hideDshNative();
	assert.deepEqual(calls, [
		["lh:workspace:select"], ["lh:workspace:open", "math", "DSHLearn"],
		["lh:workspace:preview-html", "ticket", "demo.html", "<p>demo</p>"], ["lh:workspace:close-html", "ticket"],
		["lh:workspace:dsh", "math"], ["lh:workspace:voice-start"], ["lh:workspace:voice-append", "ticket", "draft"], ["lh:workspace:hide"],
	]);
	let closed;
	const unsubscribe = dsh.onDshNativeClosed((...args) => { closed = args; });
	listeners.get("lh:workspace:closed")({ sender: {} });
	assert.deepEqual(closed, []);
	unsubscribe();
	assert.equal(listeners.has("lh:workspace:closed"), false);
});

test("native voice pins a single editable DSH session and emits only a plain-text draft", () => {
	const source = readFileSync(new URL("../electron/dsh-dictation.cjs", import.meta.url), "utf8");
	const sent = [], inserted = [];
	let receive, session = "lesson", hidden = false;
	const editor = {
		textContent: "草稿",
		getClientRects: () => hidden ? [] : [{}],
		closest: selector => selector === "[data-conversation-session]" ? { getAttribute: () => session } : null,
		focus: () => { document.activeElement = editor; },
		dispatchEvent(event) { inserted.push([event.type, ...event.data]); return false; },
	};
	const document = {
		querySelectorAll: () => [editor],
		createRange: () => ({ selectNodeContents: () => {}, collapse: () => {} }),
	};
	const scope = {
		process: { isMainFrame: true }, document,
		window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
		require: id => {
			assert.equal(id, "electron");
			return { ipcRenderer: {
				on: (key, fn) => { assert.equal(key, "lh:dsh:dictation"); receive = fn; },
				send: (...args) => sent.push(args),
			} };
		},
		DataTransfer: class { setData(type, text) { this.data = [type, text]; } },
		ClipboardEvent: class { constructor(type, { clipboardData }) { this.type = type; this.data = clipboardData.data; } },
	};
	runInNewContext(source, scope);
	const accept = (id, ticket, text) => {
		receive({}, { id, ticket, text });
		const [channel, ok] = sent.pop();
		assert.equal(channel, "lh:dsh:dictation:" + id);
		return ok;
	};
	assert.equal(accept("1"), true);
	session = "another";
	assert.equal(accept("2", "1", "wrong conversation"), false);
	hidden = true;
	assert.equal(accept("3"), false);
	hidden = false;
	assert.equal(accept("4"), true);
	assert.equal(accept("5", "4", "语音草稿"), true);
	assert.equal(accept("6", "4", "replay"), false);
	assert.deepEqual(inserted, [["paste", "text/plain", " 语音草稿"]]);
	assert.equal(scope.window.lh, undefined);
});

test("Main checks package identity, contents and use before pruning old builds", { skip: process.platform !== "win32" }, () => {
	const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", join(import.meta.dirname, "dsh-main-retention.ps1")],
		{ encoding: "utf8", windowsHide: true });
	assert.match(result, /Main retention verified/);
});

test("Main can require full classroom validation before updating its shortcuts", () => {
	assert.deepEqual(mainChecks({}), ["tests/dsh/providers.smoke.ts"]);
	const all = mainChecks({ LH_DSH_BROWSER_TEST: "1", LH_DSH_VOICE_MODEL: "voice-path", LH_DSH_TEST_ELECTRON: "electron.exe" });
	assert.deepEqual(all, ["providers","onboarding","workspace","advanced","delegation","answer-retry","voice","embedded"].map(t => "tests/dsh/" + t + ".smoke.ts"));
	assert.deepEqual(mainChecks({ LH_DSH_BROWSER_TEST: "1" }), all.slice(0, 6));
});

test("Main runs side by side without a release feed or shared package identity", () => {
	const main = mainConfiguration("main-output");
	const stable = configuration();
	assert.equal(main.appId, stable.appId + ".main");
	assert.equal(main.extraMetadata.name, "learnharness-dsh-main");
	assert.equal(main.win.executableName, "LearnHarness DSH Main");
	assert.equal(main.directories.output, "main-output");
	assert.equal(main.publish, null);
	assert.equal(main.nsis, undefined);
	assert.equal(main.win.target[0].target, "dir");
	assert.deepEqual(stable.publish, [feed]);
	assert.deepEqual(main.extraResources, [...stable.extraResources, { from: "build/dsh-tray", to: "dsh-tray" }]);
	assert.equal(stable.extraResources.some(item => item.to === "dsh-tray"), false);
});

test("numbered alpha setup is validated only for the matching offline build", () => {
	const alpha = manifest("1.0.1-alpha.1");
	assert.equal(alpha.path, "LearnHarness-DSH-1.0.1-alpha.1-x64-Setup.exe");
	assert.throws(() => validateManifest(alpha), /stable DSH update/);
	assert.throws(() => validateManifest(alpha, { packagedVersion: "1.0.1-alpha.2" }));
	assert.equal(validateManifest(alpha, { packagedVersion: alpha.version }), alpha);
	for (const version of ["1.0.1-alpha", "1.0.1-alpha.01", "1.0.1-alpha.1/other"]) assert.throws(() => installerName(version));
});

test("reject upstream assets, external URLs, mixed feeds and invalid checksums", () => {
	const valid = manifest("1.0.0");
	for (const name of ["LearnHarness-1.0.0-x64-setup.exe", "../setup.exe", "https://example.org/setup.exe", installerName("1.0.1")]) {
		assert.throws(() => validateManifest({ ...valid, path: name, files: [{ ...valid.files[0], url: name }] }));
	}
	assert.throws(() => validateManifest({ ...valid, files: valid.files.concat(valid.files) }));
	assert.throws(() => validateManifest({ ...valid, sha512: "wrong" }));
	assert.throws(() => validateManifest({ ...valid, packages: {} }));
	assert.throws(() => installerName("1.0.0-beta.1"));
});

test("only a matching installed DSH setup is removed, retaining the differential base and newer pending update", async t => {
	const { mkdir, mkdtemp, rm, writeFile, readFile, symlink } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const local = await mkdtemp(join(tmpdir(), "lh-update-"));
	t.after(() => rm(local, { recursive: true, force: true }));
	const cache = join(local, "learnharness-dsh-updater");
	const pending = join(cache, "pending");
	const base = join(cache, "installer.exe");
	const copy = join(pending, installerName("1.0.0"));
	const newer = join(pending, installerName("1.0.1"));
	const clean = () => cleanInstalledCopy("1.0.0", local);
	assert.equal(await clean(), 0);
	await mkdir(pending, { recursive: true });
	await writeFile(copy, "setup");
	await writeFile(newer, "newer");
	await writeFile(base, "other");
	assert.equal(await clean(), 0);
	await writeFile(base, "setup");
	assert.equal(await clean(), 5);
	await assert.rejects(readFile(copy), { code: "ENOENT" });
	assert.equal(await readFile(base, "utf8"), "setup");
	assert.equal(await readFile(newer, "utf8"), "newer");
	assert.equal(await clean(), 0);
	const outside = join(local, "outside");
	await mkdir(outside);
	await writeFile(join(outside, installerName("1.0.0")), "setup");
	const { rename } = await import("node:fs/promises");
	await rename(pending, join(cache, "saved"));
	await symlink(outside, pending, "junction");
	assert.equal(await clean(), 0);
	assert.equal(await readFile(copy, "utf8"), "setup");
});

test("real NSIS updater requests only the DSH manifest and accepts only a newer stable version", async t => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = await mkdtemp(join(tmpdir(), "lh-dsh-update-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const updater = createUpdater({ version: "1.0.0", isPackaged: true, userDataPath: dir, whenReady: async () => {} });
	assert.equal(updater.disableDifferentialDownload, false);
	assert.equal(updater.disableWebInstaller, true);
	assert.equal(updater.autoDownload, false);
	assert.equal(updater.autoInstallOnAppQuit, false);
	updater.logger = null;
	const provider = await updater.clientPromise;
	for (const version of ["0.9.1", "1.0.0", "1.0.1"]) {
		const info = manifest(version);
		provider.httpRequest = async target => {
			assert.equal(target.origin + target.pathname, url + "learnharness-dsh-win-x64.yml");
			return JSON.stringify(info);
		};
		const result = await updater.checkForUpdates();
		assert.equal(result.isUpdateAvailable, version === "1.0.1");
		assert.ok(result.downloadPromise == null);
		const file = provider.resolveFiles(result.updateInfo)[0];
		const tag = version => release.homepage + "/releases/download/dsh-" + version + "/";
		assert.equal(file.url.href, tag(version) + info.path);
		assert.equal(file.info.sha512, info.sha512);
		assert.throws(() => provider.resolveFiles({ ...info, path: "Other.exe" }));
		if (result.isUpdateAvailable) {
			const [oldMap, newMap] = await provider.getBlockMapFiles(file.url, "1.0.0", version);
			assert.equal(oldMap.href, tag("1.0.0") + installerName("1.0.0") + ".blockmap");
			assert.equal(newMap.href, tag(version) + info.path + ".blockmap");
		}
	}
});
