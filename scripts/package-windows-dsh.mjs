import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stageInstallerServer } from "./dsh-installer-payload.mjs";
import { writeQuickPack } from "./dsh-quick-pack.mjs";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml");
const release = require("../dsh-windows.json");
const highlights = require("./dsh-release-highlights.json");
const { readHighlights } = require("../electron/dsh-highlights.cjs");
const { feed, installerName, validateManifest } = require("../electron/dsh-windows-updates.cjs");
const root = resolve(import.meta.dirname, "..");
const output = join(root, "dist", "dsh-windows");

export function releaseHighlights(version) {
	const entry = highlights[version];
	return entry && readHighlights({ ...entry, version }, version);
}

export function configuration() {
	// Reuse only the reviewed shell dependency list and notices, never the
	// upstream publish settings, private beta stamp or product-only modules.
	const base = yaml.load(readFileSync(join(root, "electron-builder.yml"), "utf8"));
	const electronVersion = require("electron/package.json").version;
	const notes = releaseHighlights(release.version);
	const archive = join(root, "dist", "windows-private-dsh-beta-inputs", "electron-v" + electronVersion + "-win32-x64.zip");
	if (existsSync(archive) && createHash("sha256").update(readFileSync(archive)).digest("hex") !==
		"41a1ffa0541cb0f2c9b9fe920dd2cef1793ad0ea2ada1a9582958880f4d1b23c") throw new Error("Unexpected Electron archive");
	return {
		extends: null, appId: release.appId, productName: release.productName,
		electronVersion, ...(existsSync(archive) && { electronDist: archive }),
		extraMetadata: { name: release.name, version: release.version, homepage: release.homepage,
			productName: release.productName, main: "electron/main.cjs", ...(notes && { dshHighlights: notes }) },
		directories: { output, buildResources: "build" },
		// Use the native makensis.exe entry on Windows (the bundled .cmd
		// launcher loses quotes on the generated NSIS version commands).
		toolsets: { nsis: "0.0.0", winCodeSign: "1.1.0" },
		npmRebuild: false,
		files: [...base.files, "dsh-windows.json"],
		extraResources: [
			{ from: "LICENSE", to: "licenses/LearnHarness-AGPL-3.0.txt" },
			...base.extraResources.filter(item => item.to.startsWith("licenses/")),
		],
		afterPack: "./scripts/pack-dsh-server.cjs",
		win: { icon: "build/icon.ico", executableName: "LearnHarness DSH", target: [{ target: "nsis", arch: ["x64"] }],
			artifactName: installerName(release.version), signExecutable: false },
		nsis: { oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: true,
			createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: release.productName,
			deleteAppDataOnUninstall: false, installerLanguages: ["en_US", "zh_CN", "zh_TW"] },
		publish: [feed],
	};
}

async function digest(file, algorithm, encoding) {
	const hash = createHash(algorithm);
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest(encoding);
}

export function mainConfiguration(directory) {
	const config = configuration();
	const name = release.productName + " Main";
	config.productName = name;
	config.appId += ".main";
	config.extraMetadata.name += "-main";
	config.extraMetadata.productName = name;
	delete config.extraMetadata.dshHighlights;
	config.extraResources = [
		...config.extraResources,
		{ from: "build/dsh-tray", to: "dsh-tray" },
	];
	config.directories.output = directory;
	config.win.executableName = name;
	config.win.target = [{ target: "dir", arch: ["x64"] }];
	config.publish = null;
	delete config.nsis;
	return config;
}

export function mainChecks(env) {
	const checks = ["providers"];
	if (env.LH_DSH_BROWSER_TEST === "1") {
		checks.push("onboarding", "workspace", "advanced", "delegation", "answer-retry");
		if (env.LH_DSH_VOICE_MODEL) checks.push("voice");
		if (env.LH_DSH_TEST_ELECTRON) checks.push("embedded");
	}
	return checks.map(name => "tests/dsh/" + name + ".smoke.ts");
}

// Three balanced shards for tests/dsh/providers.smoke.ts (independent random
// ports + per-test temp homes). Every top-level test title must match exactly
// one shard; any future unlisted test falls into an extra shard, never skipped.
export const PROVIDER_SMOKE_SHARDS = [
	/^(?:desktop graph lookup reaches the model on demand in creator, teaching and practice and follows live settings|creator practice can check an assistant then pose a booklet question with a blank target|DSH prices distinguish direct catalog entries, routed references and ambiguous aliases)$/,
	/^(?:Windows DSH settings, live catalog and classroom use the same provider|custom Chat effort defaults stay in sync with the catalog and the wire without changing a saved map)$/,
	/^(?:provider discovery and per-model settings survive a DSH restart|the bundled DeepSeek adapter can open deepseek-flash with max reasoning|packaged picker resolves the routed Flash model without changing its ID or billing)$/,
];

export function providerSmokeShardPatterns(source) {
	const titles = [...source.matchAll(/^test\("([^"]+)"/gmu)].map((m) => m[1] ?? "");
	const patterns = PROVIDER_SMOKE_SHARDS.map((re) => re.source);
	const rest = titles.filter((title) => !PROVIDER_SMOKE_SHARDS.some((re) => re.test(title)));
	if (rest.length) patterns.push("^(?:" + rest.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")$");
	return patterns;
}

async function runMainChecks(checks, env) {
	const baseArgs = ["--import", "tsx", "--test"];
	const runEnv = { ...env };
	const unsharded = () => execFileSync(process.execPath, [...baseArgs, "--test-concurrency=1", ...checks], { cwd: root, stdio: "inherit", env: runEnv });
	if (env.LH_DSH_SMOKE_SHARDS === "0" || checks.length !== 1 || checks[0] !== "tests/dsh/providers.smoke.ts") {
		return unsharded();
	}
	const source = readFileSync(join(root, checks[0]), "utf8");
	const patterns = providerSmokeShardPatterns(source);
	const started = Date.now();
	const results = await Promise.all(patterns.map((pattern, index) => new Promise((resolvePromise) => {
		const child = spawn(process.execPath, [...baseArgs, "--test-concurrency=1", "--test-name-pattern=" + pattern, checks[0]],
			{ cwd: root, env: runEnv, stdio: "inherit", windowsHide: true });
			child.on("error", (error) => resolvePromise(String(error)));
			child.on("exit", (code, signal) => resolvePromise(code === 0 ? null : `shard ${index + 1} exited ${code ?? signal}`));
		})));
	console.log(`[package-windows-dsh] ${patterns.length} parallel smoke shards took ${((Date.now() - started) / 1000).toFixed(1)}s`);
	const failures = results.filter(Boolean);
	if (failures.length) throw new Error("Main smoke shards failed: " + failures.join(", "));
}

async function main() {
	if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 required");
	const { config: { env } } = JSON.parse(readFileSync(join(root, ".next/required-server-files.json"), "utf8"));
	if (env.LH_HOMEPAGE !== release.homepage || env.LH_VERSION !== release.version || env.LH_RELEASE_PREFIX !== "dsh-") {
		throw new Error("Run npm run desktop:dsh:windows to rebuild the DSH interface");
	}
	const { build, Platform, Arch } = require("electron-builder");
	if (process.argv.includes("--main")) {
		const id = env.LH_DSH_MAIN_BUILD;
		if (!/^[0-9a-f]{10,40}-\d{8}T\d{9}Z$/.test(id) || id !== process.env.LH_DSH_MAIN_BUILD) throw new Error("Rebuild Main first");
		const base = process.env.LH_DSH_MAIN_ROOT || join(process.env.LOCALAPPDATA, "Programs", "LearnHarness DSH Main");
		const directory = resolve(base, "builds", id);
		if (existsSync(directory)) throw new Error("Main build already exists");
		const config = join(root, "dist", "dsh-main-builder.json");
		mkdirSync(output, { recursive: true });
		const mainConfig = mainConfiguration(directory);
		const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		if (!/^[a-f0-9]{40}$/.test(commit) || !commit.startsWith(id.split("-")[0])) throw new Error("Main revision changed during build");
		mainConfig.extraMetadata.dshMainCommit = commit;
		writeFileSync(config, JSON.stringify(mainConfig, null, 2));
		await build({ projectDir: root, config, targets: Platform.WINDOWS.createTarget(["dir"], Arch.x64), publish: "never" });
		const app = join(directory, "win-unpacked");
		const exe = join(app, "LearnHarness DSH Main.exe");
		const server = join(app, "resources", "server");
		const linkMain = (...args) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
			join(root, "scripts/link-dsh-main.ps1"), exe, id, ...args], { windowsHide: true, stdio: "inherit" });
		// Record only the freshly packed payload. No shortcuts or cleanup
		// until the checks finish, including for manually activated builds.
		linkMain("-RecordOnly");
		// Run isolated integration tests against the new binaries before switching shortcuts.
		await runMainChecks(mainChecks(process.env), { ...process.env, LH_DSH_SMOKE_SERVER: server, LH_DSH_SMOKE_ELECTRON: exe });
		if (process.env.LH_MAIN_STAGE_ONLY !== "1") {
			writeFileSync(join(directory, ".main-managed"), id, { flag: "wx" });
			linkMain();
		}
		console.log("LearnHarness DSH Main ready", exe);
		return;
	}
	if (env.LH_DSH_MAIN_BUILD) throw new Error("Never publish a Main build through the Release channel");
	mkdirSync(output, { recursive: true });
	// Explicit file prevents builder from merging the root release config.
	const config = join(root, "dist", "dsh-windows-builder.json");
	const settings = configuration();
	const restoreUnpacked = await stageInstallerServer(root, settings);
	writeFileSync(config, JSON.stringify(settings, null, 2));
	await build({ projectDir: root, config, targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64), publish: "never" });
	const name = installerName(release.version);
	const pristine = restoreUnpacked(join(output, name));
	// Refuse to finalize distribution checksums if the packaged classroom
	// cannot start or the updater's consent and lock regressions fail.
	const unpacked = join(output, "win-unpacked");
	const quick = writeQuickPack(unpacked, pristine, settings.extraMetadata.dshQuick, output);
	const testElectron = process.env.LH_DSH_TEST_ELECTRON || join(root, "node_modules/electron/dist/electron.exe");
	execFileSync(process.execPath, [
		"--import", "tsx", "--test", "--test-concurrency=3",
		"tests/dsh-startup.test.ts", "tests/dsh-update-flow.test.cjs", "tests/dsh-quick.test.mjs",
		"tests/dsh-upgrade.test.mjs", "tests/dsh/standalone.smoke.ts", "tests/dsh/restart.smoke.ts",
	], {
		cwd: root, stdio: "inherit", windowsHide: true,
		env: { ...process.env, LH_BUILD_DSH_WINDOWS: "1", LH_DSH_SMOKE_SERVER: join(unpacked, "resources/server"),
			LH_DSH_RELEASE_PROBE: process.env.LH_DSH_TEST_ELECTRON || (existsSync(testElectron) ? testElectron : undefined),
			LH_DSH_SMOKE_ELECTRON: join(unpacked, "LearnHarness DSH.exe") },
	});
	const generated = release.channel + ".yml";
	const channel = release.version.includes("-alpha.") ? release.channel + "-alpha.yml" : generated;
	const manifest = validateManifest(yaml.load(readFileSync(join(output, generated), "utf8")), { packagedVersion: release.version });
	if (manifest.path !== name || manifest.sha512 !== await digest(join(output, name), "sha512", "base64")) {
		throw new Error("Installer does not match the DSH update manifest");
	}
	manifest.dshQuick = quick.descriptor;
	// Publish the same copy that ships inside the app for offline restarts.
	if (settings.extraMetadata.dshHighlights) manifest.dshHighlights = settings.extraMetadata.dshHighlights;
	writeFileSync(join(output, generated), yaml.dump(manifest, { lineWidth: -1, noRefs: true }));
	if (channel !== generated) renameSync(join(output, generated), join(output, channel));
	const checksums = [];
	for (const file of [name, name + ".blockmap", quick.name, channel]) {
		checksums.push(await digest(join(output, file), "sha256", "hex") + "  " + file);
	}
	writeFileSync(join(output, "SHA256SUMS-windows.txt"), checksums.join("\n") + "\n");
	console.log("Verified Windows release files in", output);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
