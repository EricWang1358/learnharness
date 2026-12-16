import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
	betaPlan, buildPrivateWindowsBetaForQa, checkBetaConfiguration, inspectReviewedElectronTree, inspectUnpacked, qaAliasResourceRules,
} from "../scripts/build-windows-private-beta.mjs";
import { DSH_RUNTIME_FILES } from "../scripts/dsh-runtime-files.mjs";

const require = createRequire(import.meta.url);
const { BETA, BETA_REFUSAL, allowStableStart, bindBetaProfile, classifyBuild } = require("../electron/windows-private-beta.cjs");
const metadata = Object.freeze({
	name: BETA.name, productName: BETA.productName, main: "electron/main.cjs",
	learnharnessDesktopFlavor: BETA.flavor, learnharnessPrivateAppId: BETA.appId,
});
const execution = Object.freeze({
	platform: "win32", arch: "x64", packaged: true, execPath: "C:\\isolated-beta\\LearnHarnessDshBeta.exe",
});
const stable = Object.freeze({ name: "learnharness", productName: "LearnHarness", main: "electron/main.cjs" });
const stablePath = "C:\\existing-stable\\LearnHarness.exe";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-private-win-beta-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function write(name: string, text: string | Buffer) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	}
	function copy(name: string) {
		return write(name, fs.readFileSync(new URL(`../${name}`, import.meta.url)));
	}
	function run(args: string[]) {
		const env: NodeJS.ProcessEnv = {
			NODE_ENV: "test", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
			APPDATA: root, LOCALAPPDATA: root, HOME: root, USERPROFILE: root,
			TMPDIR: root, TMP: root, TEMP: root,
			LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_TAURI_SERVICE_BRIDGE: "1",
			// This is an inert fixture string. The fake shell refuses before any
			// browser or child could read it.
			LH_DEV_URL: "http://127.0.0.1:1/",
		};
		return spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 8_000, windowsHide: true });
	}
	return { root, write, copy, run };
}

test("only an exactly stamped packaged Windows x64 beta gets the beta identity", () => {
	assert.equal(classifyBuild(metadata, execution), "private-beta");
	assert.equal(classifyBuild(stable, { ...execution, execPath: stablePath }), "stable");
	for (const wrong of [
		{ platform: "linux" }, { arch: "arm64" }, { packaged: false }, { execPath: stablePath },
	]) assert.equal(classifyBuild(metadata, { ...execution, ...wrong }), "invalid-beta");
	assert.equal(classifyBuild(stable, execution), "invalid-beta", "a renamed beta must not start as stable");
	for (const key of Object.keys(metadata)) {
		assert.equal(classifyBuild({ ...metadata, [key]: undefined }, execution), "invalid-beta");
	}
});

test("stable identity still enters the stable boot; the beta permits no Electron work before exit", () => {
	const events: (number | string)[] = [];
	const app = new Proxy({ isPackaged: true, exit: (code: number) => events.push(code) }, {
		get(target, name) {
			if (name === "isPackaged" || name === "exit") return target[name];
			assert.fail("Beta selected an Electron capability before admission");
		},
	});
	const note = (message: string) => events.push(message);
	assert.equal(allowStableStart(app, stable, { ...execution, execPath: stablePath }, note), true);
	assert.deepEqual(events, []);
	assert.equal(allowStableStart(app, metadata, execution, note), false);
	assert.deepEqual(events, [BETA_REFUSAL, 2]);
});

test("the actual CJS entry returns before reading a profile, stable modules or a helper flag", t => {
	const { root, write, copy, run } = fixture(t);
	const entry = copy("electron/main.cjs");
	copy("electron/windows-private-beta.cjs");
	copy("electron/windows-private-beta-dsh-entry.cjs");
	copy("electron/windows-private-beta-product-build.cjs");
	write("package.json", JSON.stringify(metadata));
	write("node_modules/electron/index.js", `
		const incapable = new Proxy({}, { get() { throw new Error('stable path touched'); } });
		const app = new Proxy({ isPackaged: true, exit: code => { process.exitCode = code; } }, {
			get(target, name) { if (name in target) return target[name]; throw new Error('app touched'); }
		});
		module.exports = { app, BrowserWindow: incapable, session: incapable, shell: incapable };
	`);
	const invocation = ["-e", `
		// Simulate package metadata/OS facts, not Windows Electron itself.
		for (const [key, value] of Object.entries({ platform: 'win32', arch: 'x64', execPath: ${JSON.stringify(execution.execPath)} }))
			Object.defineProperty(process, key, { value });
		process.argv.push('--browser-service');
		require(${JSON.stringify(entry)});
	`];
	const result = run(invocation);
	assert.ifError(result.error);
	assert.equal(result.status, 2);
	assert.equal(result.stdout, "");
	assert.deepEqual(result.stderr.trim().split(/\r?\n/u), [BETA_REFUSAL, "LH_BETA_WINDOW_QA/1 REFUSED"]);
	assert.deepEqual(fs.readdirSync(root).sort(), ["electron", "node_modules", "package.json"]);

	write("package.json", JSON.stringify(stable));
	const partial = run(invocation);
	assert.ifError(partial.error);
	assert.equal(partial.status, 2);
	assert.match(partial.stderr, /^Windows private beta metadata or execution mode was refused\./u);
});

function profileApp(root: string) {
	const events: string[][] = [];
	return {
		events,
		getPath(name: string) { assert.equal(name, "appData"); return root; },
		setName(name: string) { events.push(["name", name]); },
		setAppUserModelId(appId: string) { events.push(["appId", appId]); },
		setPath(name: string, directory: string) { events.push([name, directory]); },
	};
}

test("the unmounted profile helper picks distinct data and Chromium directories without copying stable data", t => {
	const { root, write } = fixture(t);
	const old = write("LearnHarness/data/stable.json", "original synthetic profile");
	const app = profileApp(root);
	const selected = bindBetaProfile(app);
	const userData = path.join(root, BETA.productName);
	const sessionData = path.join(userData, "Chromium");
	assert.deepEqual(selected, { userData, sessionData });
	assert.deepEqual(app.events, [
		["name", BETA.productName], ["appId", BETA.appId], ["userData", userData], ["sessionData", sessionData],
	]);
	assert.ok(fs.statSync(sessionData).isDirectory());
	assert.deepEqual(fs.readdirSync(path.join(userData, "data")), []);
	assert.equal(fs.readFileSync(old, "utf8"), "original synthetic profile");
	assert.deepEqual(bindBetaProfile(profileApp(root)), selected, "only the existing beta-marked profile is reusable");
});

test("unknown, redirected and credential-bearing beta profiles are refused before setPath", t => {
	const { root, write } = fixture(t);
	const old = write("LearnHarness/data/stable.json", "protected synthetic contents");
	const beta = path.join(root, BETA.productName);
	const app = profileApp(root);
	fs.mkdirSync(beta);
	assert.throws(() => bindBetaProfile(app), /independent Windows private beta profile/u);
	fs.rmdirSync(beta);
	fs.symlinkSync(path.join(root, "LearnHarness"), beta, process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => bindBetaProfile(app), /independent Windows private beta profile/u);
	fs.unlinkSync(beta);
	bindBetaProfile(profileApp(root));
	fs.rmdirSync(path.join(beta, "Chromium"));
	fs.symlinkSync(path.dirname(old), path.join(beta, "Chromium"), process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => bindBetaProfile(app), /independent Windows private beta profile/u);
	fs.unlinkSync(path.join(beta, "Chromium"));
	write(`${BETA.productName}/auth.json`, "unread local fixture");
	assert.throws(() => bindBetaProfile(app), /independent Windows private beta profile/u);
	assert.deepEqual(app.events, []);
	assert.equal(fs.readFileSync(old, "utf8"), "protected synthetic contents");
});

test("the installed builder resolves a Windows x64 dir-only beta with no update provider", async () => {
	const checked = await checkBetaConfiguration();
	assert.deepEqual(checked, betaPlan());
	assert.equal(checked.status, "blocked-unverified-dsh-classroom");
	assert.equal(checked.appId, "io.github.ericwang1358.learnharness.dsh.beta");
	assert.deepEqual(checked.builderArgs.slice(-5), ["--win", "--x64", "--dir", "--publish", "never"]);
	const { getConfig } = require("app-builder-lib/out/util/config/config.js");
	const { resolveFunction } = require("app-builder-lib/out/util/resolve.js");
	const project = path.dirname(import.meta.dirname);
	const configured = await getConfig(project, "electron-builder.windows-private-beta.yml", null);
	const resolvedHook = await resolveFunction("module", configured.beforePack, "beforePack", project);
	assert.equal(typeof resolvedHook, "function");
	assert.throws(() => resolvedHook(), /required DSH classroom has not been verified/u);
});

test("the pinned Packager reads the explicit beta config and isolates QA output without authorizing it", async t => {
	const { root, write } = fixture(t);
	const project = path.dirname(import.meta.dirname);
	const { Packager, Platform, Arch } = require("app-builder-lib");
	const { getConfig } = require("app-builder-lib/out/util/config/config.js");
	const { resolveFunction } = require("app-builder-lib/out/util/resolve.js");
	const output = path.join(root, "fresh-qa");
	const files = ["!**/*", ...shellSources, "package.json"];
	const template = await getConfig(project, "electron-builder.windows-private-beta.yml", null);
	template.directories.output = output;
	template.files = [{ filter: [...files] }];
	const config = write("qa-builder-input.json", JSON.stringify(template));
	const packager = new Packager({ projectDir: project, config, targets: Platform.WINDOWS.createTarget("dir", Arch.x64), publish: "never" });
	await packager.validateConfig();
	assert.equal(packager.config.extends, null);
	assert.deepEqual(packager.config.directories, { output, buildResources: "build" });
	assert.deepEqual(packager.config.files, [{ filter: files }], "the exact Win build override cannot merge the YAML glob or a stable dependency");
	assert.deepEqual(packager.config.win.target, [{ target: "dir", arch: ["x64"] }]);
	assert.equal(packager.config.publish, null);
	assert.equal(packager.config.afterPack, undefined, "no stable pack hook was merged in");
	const hook = await resolveFunction("module", packager.config.beforePack, "beforePack", project);
	assert.throws(() => hook({ outDir: output, appOutDir: path.join(output, "win-unpacked"), arch: Arch.x64,
		electronPlatformName: "win32", targets: [], packager: { config: packager.config, packagerOptions: packager.options, projectDir: project },
	}), /No unpacked candidate or ZIP was emitted/u);
	assert.equal(fs.existsSync(output), false);
});

test("the locked matcher excludes all eight source junctions without pruning ordinary resources or the owned overlay", t => {
	const { root } = fixture(t);
	const qaRoot = path.join(root, "dist", ".lh-private-beta-qa-A0b1C2");
	const overlayRoot = path.join(qaRoot, ".next-alias-overlay");
	// Literal synthetic identifiers; Win source proof is the independent
	// helper receipt, not this locked-builder pattern test.
	const aliasPaths = Array.from({ length: 8 }, (_, index) =>
		`standalone/.next/node_modules/${index % 2 ? "@scope/" : ""}alias-${index}-hash`);
	const recipe = qaAliasResourceRules({ projectRoot: root, qaRoot, overlayRoot, aliasPaths });
	const [original, overlay] = recipe.extraResources.slice(-2);
	assert.equal(original?.from, ".next");
	assert.equal(overlay?.from, "dist/.lh-private-beta-qa-A0b1C2/.next-alias-overlay");
	assert.deepEqual(original?.filter?.slice(0, 2), ["standalone/**/*", "dsh/**/*"]);
	assert.deepEqual(original?.filter?.slice(2), aliasPaths.flatMap(name => ["!" + name, `!${name}/**/*`]));
	assert.deepEqual(overlay?.filter, ["standalone/.next/node_modules/", ...aliasPaths.flatMap(name => [name, `${name}/**/*`])]);
	assert.throws(() => qaAliasResourceRules({ projectRoot: root, qaRoot, overlayRoot: path.join(root, "unowned"), aliasPaths }), /not an isolated, literal set/u);
	assert.throws(() => qaAliasResourceRules({ projectRoot: root, qaRoot, overlayRoot, aliasPaths: [...aliasPaths.slice(1), "standalone/.next/node_modules/*"] }), /not an isolated, literal set/u);
	assert.throws(() => qaAliasResourceRules({ projectRoot: root, qaRoot, overlayRoot, aliasPaths: aliasPaths.slice(1) }), /not an isolated, literal set/u);
	assert.equal(fs.existsSync(qaRoot), false);
});

test("an ordinary or unsupported caller cannot create a QA dir", async () => {
	await assert.rejects(buildPrivateWindowsBetaForQa(), /Windows x64 verification requires|select the exact private QA checkout/u);
});

test("using stable config inheritance is refused, not interpreted as overriding NSIS", async t => {
	const { root, write, copy } = fixture(t);
	const configuration = "electron-builder.windows-private-beta.yml";
	copy(configuration);
	copy("electron-builder.yml");
	write("package.json", JSON.stringify(stable));
	write(configuration, fs.readFileSync(path.join(root, configuration), "utf8").replace("extends: null", "extends: ./electron-builder.yml"));
	await assert.rejects(checkBetaConfiguration(root), /build configuration is not isolated/u);
});

test("even beta-looking flags do not cause the packaging entry to emit files", t => {
	const { root, copy, run } = fixture(t);
	const script = copy("scripts/build-windows-private-beta.mjs");
	copy("scripts/dsh-runtime-files.mjs");
	copy("electron/windows-private-beta.cjs");
	copy("electron/windows-private-beta-dsh-entry.cjs");
	copy("electron/windows-private-beta-product-build.cjs");
	for (const args of [[], ["--zip"], ["--publish", "always"], ["--prepare-local-qa"]]) {
		const result = run([script, ...args]);
		assert.ifError(result.error);
		assert.equal(result.status, 2);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr.trim(), BETA_REFUSAL + " No unpacked candidate or ZIP was emitted.");
	}
	assert.equal(fs.existsSync(path.join(root, "dist")), false);
});

function gitListing(name: string, bytes: Buffer) {
	const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
	return `100644 blob ${blob}\t${name}\0`;
}

const shellSources = [
	"electron/main.cjs", "electron/windows-private-beta.cjs", "electron/windows-private-beta-dsh-entry.cjs",
	"electron/windows-private-beta-product-profile.cjs", "electron/windows-private-beta-classroom-preload.cjs",
	"electron/windows-private-beta-product-document-witness.cjs",
] as const;

test("reviewed manifest checks file bytes and rejects ignored Electron files without reading them", t => {
	const { root, write } = fixture(t);
	const bytes = Buffer.from("synthetic reviewed shell content");
	let tree = "";
	for (const name of shellSources) { write(name, bytes); tree += gitListing(name, bytes); }
	assert.deepEqual([...inspectReviewedElectronTree(root, tree).files.keys()].sort(), [...shellSources].sort());
	const ignored = write("electron/.env", "synthetic private-looking entry not in the tree");
	assert.throws(() => inspectReviewedElectronTree(root, tree), /unreviewed entry/u);
	fs.unlinkSync(ignored);
	write(shellSources[0], "changed reviewed file");
	assert.throws(() => inspectReviewedElectronTree(root, tree), /does not match its reviewed bytes/u);
});

test("read-only unpacked inspection uses a real ASAR fixture, rejects a feed and requires the DSH receipt", async t => {
	const { root, write } = fixture(t);
	const output = path.join(root, "win-unpacked");
	const resources = "win-unpacked/resources/";
	write("asar-src/package.json", JSON.stringify(metadata));
	let tree = "";
	for (const name of shellSources) {
		const bytes = fs.readFileSync(new URL(`../${name}`, import.meta.url));
		write("asar-src/" + name, bytes);
		tree += gitListing(name, bytes);
	}
	const manifest = inspectReviewedElectronTree(path.join(root, "asar-src"), tree);
	write(`win-unpacked/${BETA.executable}`, "non-executable fixture");
	write(resources + "server/standalone/server.js", "non-running classroom fixture");
	write(resources + "server/dsh/node.exe", "non-executable public test placeholder");
	write(resources + "server/dsh/LICENSE-node", "synthetic license - do not distribute");
	write(resources + "server/dsh/node_modules/synthetic/package.json", "{}");
	for (const name of DSH_RUNTIME_FILES) {
		write(resources + "server/dsh/" + name, fs.readFileSync(new URL(`../runtime/dsh/${name}`, import.meta.url)));
	}
	const { createPackage, uncache } = require("@electron/asar");
	const archive = path.join(output, "resources", "app.asar");
	const create = async () => { uncache(archive); await createPackage(path.join(root, "asar-src"), archive); };
	await create();
	assert.equal(inspectUnpacked(output, manifest), BETA.flavor);
	const broker = path.join(root, "asar-src", shellSources[2]);
	const brokerBytes = fs.readFileSync(broker);
	fs.unlinkSync(broker);
	await create();
	assert.throws(() => inspectUnpacked(output, manifest), /unrelated or unverified material/u);
	write("asar-src/" + shellSources[2], brokerBytes);
	await create();
	assert.equal(inspectUnpacked(output, manifest), BETA.flavor);
	const unknown = write("asar-src/electron/extra.cjs", "synthetic candidate extra file");
	await create();
	assert.throws(() => inspectUnpacked(output, manifest), /unrelated or unverified material/u);
	fs.unlinkSync(unknown);
	await create();
	const feed = write(resources + "app-update.yml", "no update provider from this fixture");
	assert.throws(() => inspectUnpacked(output), /cannot contain updater feed/u);
	fs.unlinkSync(feed);
	const defaultApp = write(resources + "default_app.asar", "must not launch a different app by default");
	assert.throws(() => inspectUnpacked(output), /unrelated or unverified material/u);
	fs.unlinkSync(defaultApp);
	const bundledAuth = write(resources + "server/standalone/auth.json", "do not read me");
	assert.throws(() => inspectUnpacked(output), /unrelated or unverified material/u);
	fs.unlinkSync(bundledAuth);
	const nestedAuth = write(resources + "server/standalone/public/fixtures/.env.local", "do not read me");
	assert.throws(() => inspectUnpacked(output), /unrelated or unverified material/u);
	fs.unlinkSync(nestedAuth);
	fs.symlinkSync(path.join(root, "asar-src"), path.join(root, resources, "server/standalone/public/elsewhere"),
		process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => inspectUnpacked(output), /unrelated or unverified material/u);
	fs.unlinkSync(path.join(root, resources, "server/standalone/public/elsewhere"));
	fs.unlinkSync(path.join(root, resources, "server/dsh/worker.ts"));
	assert.throws(() => inspectUnpacked(output), /Missing or redirected bundled DSH input/u);
});
