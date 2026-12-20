import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { configuration } from "../scripts/package-windows-dsh.mjs";

const require = createRequire(import.meta.url);

test("Windows installer reports one cumulative percentage across all four steps", {
	skip: process.platform !== "win32" || process.env.LH_BUILD_DSH_WINDOWS !== "1",
}, async t => {
	const { getMakeNsisPath } = require("app-builder-lib/out/toolsets/windows");
	const compiler = await getMakeNsisPath(configuration().toolsets.nsis);
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lh-dsh-progress-")));
	t.after(() => {
		assert.equal(realpathSync.native(root), root);
		rmSync(root, { recursive: true, force: true, maxRetries: 4 });
	});
	const options = { cwd: root, windowsHide: true, timeout: 30_000,
		env: { ...process.env, ...compiler.env, TMP: root, TEMP: root } };
	execFileSync(compiler.path, [
		"/V1", "/INPUTCHARSET", "UTF8", "/DTEST_ROOT=" + root,
		"/DSERVER_MACROS=" + resolve(import.meta.dirname, "../build/dsh-server.nsh"),
		resolve(import.meta.dirname, "dsh/progress.fixture.nsi"),
	], options);
	execFileSync(join(root, "progress.exe"), [], options);
});

// Use the release build's compiler and plug-ins. The regular unit suite
// does not install NSIS, and must not download it as a test side effect.
test("Release upgrade stages only the matching classroom and rolls back on uninstall failure", {
	skip: process.platform !== "win32" || process.env.LH_BUILD_DSH_WINDOWS !== "1",
}, async t => {
	const { getMakeNsisPath, getNsisPluginsPath } = require("app-builder-lib/out/toolsets/windows");
	const toolset = configuration().toolsets.nsis;
	const compiler = await getMakeNsisPath(toolset);
	const plugins = await getNsisPluginsPath(toolset);
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lh-dsh-upgrade-")));
	t.after(() => {
		assert.equal(realpathSync.native(root), root);
		rmSync(root, { recursive: true, force: true, maxRetries: 4 });
	});
	const options = { cwd: root, windowsHide: true, timeout: 30_000,
		env: { ...process.env, ...compiler.env, TMP: root, TEMP: root } };
	execFileSync(compiler.path, [
		"/V1", "/INPUTCHARSET", "UTF8", "/DTEST_ROOT=" + root,
		"/DNSIS_INCLUDE=" + dirname(require.resolve("app-builder-lib/templates/nsis/include/StdUtils.nsh")),
		"/DNSIS_PLUGINS=" + join(plugins, "x86-unicode"),
		"/DUPGRADE_MACROS=" + resolve(import.meta.dirname, "../build/dsh-upgrade.nsh"),
		"/DRESTORE_SCRIPT=" + resolve(import.meta.dirname, "../build/dsh-restore.cjs"),
		"/DTEST_NODE=" + process.execPath,
		resolve(import.meta.dirname, "dsh/upgrade.fixture.nsi"),
	], options);
	for (const [mode, expected] of Object.entries({
		relocated: 10, "other-product": 10, incomplete: 10, "bad-marker": 10, "local-data": 10, junction: 10,
		locked: 2, "launch-error": 2, "shell-remains": 2, success: 0, "restore-blocked": 2,
	})) {
		const dir = join(root, mode);
		const app = join(dir, "app");
		const server = join(app, "resources/server");
		const marker = createHash("sha256").update("sample").digest("hex");
		const files = {
			[mode]: "", "settings.json": "untouched", "verified/file": "new", "app/LearnHarness DSH.exe": "dummy",
			"app/Uninstall LearnHarness DSH.exe": "dummy", "app/resources/server/dsh/node.exe": "dummy",
			"app/resources/server/dsh/worker.ts": "worker", "app/resources/server/standalone/server.js": "server",
			"app/resources/server/standalone/.next/BUILD_ID": "sample",
			...(mode === "incomplete" ? {} : { "app/resources/server/.lh-ready": mode === "bad-marker" ? "0".repeat(64) : marker }),
			...(mode === "local-data" ? { "app/resources/server/standalone/data/notes": "private" } : {}),
			// The old uninstaller can fail while traversing a long dependency path.
			...(["locked", "success"].includes(mode) ? {
				["app/resources/server/dsh/node_modules/" + "long-dependency-name/".repeat(11) + "test.md"]: "deep",
			} : {}),
		};
		for (const [name, value] of Object.entries(files)) {
			const file = join(dir, name);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, value);
		}
		if (mode === "junction") {
			const external = join(dir, "other-server");
			renameSync(server, external);
			symlinkSync(external, server, "junction");
		}
		const exe = join(dir, "probe.exe");
		copyFileSync(join(root, "probe.exe"), exe);
		const result = spawnSync(exe, [], options);
		assert.equal(result.status, expected, mode + " " + (result.error ?? result.status));
		assert.equal(existsSync(server), mode !== "success", mode);
		const parked = readdirSync(root).filter(name => name.endsWith(".lh-previous"));
		assert.ok(!readdirSync(root).some(name => name.endsWith(".tmp")), mode);
		assert.equal(parked.length, mode === "restore-blocked" ? 1 : 0, mode);
		if (mode === "restore-blocked") {
			assert.deepEqual(readdirSync(server), ["occupied"]);
			assert.equal(readFileSync(join(server, "occupied"), "utf8"), "new owner");
		}
		for (const [name, value] of Object.entries(files)) {
			if (mode === "success" && name.startsWith("app/")) continue;
			const file = parked.length && name.startsWith("app/resources/server/")
				? join(root, parked[0], name.slice("app/resources/server/".length))
				: join(dir, name);
			assert.equal(readFileSync(file, "utf8"), value, mode + " " + name);
		}
	}
});
