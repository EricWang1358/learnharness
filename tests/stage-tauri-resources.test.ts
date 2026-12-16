import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DSH_RUNTIME_FILES } from "../scripts/dsh-runtime-files.mjs";
import { FIRST_RUN_SOURCE_PATHS } from "../scripts/tauri-first-run-resources.mjs";

const nodeName = process.platform === "win32" ? "node.exe" : "node";
const junction = process.platform === "win32" ? "junction" : "dir";
// Staging and verifying hundreds of individual files on a cold NTFS volume
// can take over 30 seconds. This bounds only the test's child processes.
const stageTimeout = process.platform === "win32" ? 90_000 : 15_000;

let pinnedInputs: Map<string, Buffer> | undefined;

function fixtureEnvironment(empty: string): NodeJS.ProcessEnv {
	return {
		NODE_ENV: "test", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
		HOME: empty, USERPROFILE: empty, APPDATA: empty, LOCALAPPDATA: empty,
		TMP: empty, TEMP: empty, TMPDIR: empty,
	};
}

function fixture(t: TestContext, bundled = false) {
	const work = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "lh-tauri-stage-"));
	t.after(() => fs.rmSync(work, { recursive: true, force: true }));
	const repo = path.join(work, "repo");
	const output = path.join(repo, ".next", "tauri-resources");
	function write(name: string, text: string | Buffer = "fixture", mode?: number) {
		const file = path.join(repo, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text, { mode });
		return file;
	}

	for (const name of ["stage-tauri-resources.mjs", "dsh-runtime-files.mjs", "tauri-first-run-resources.mjs"]) {
		const destination = write("scripts/" + name);
		fs.copyFileSync(new URL("../scripts/" + name, import.meta.url), destination);
	}
	write("scripts/tauri-service-bridge.cjs", "throw new Error('Do not execute bridge at build time');");
	write(".next/standalone/server.js", "throw new Error('Do not execute server at build time');");
	write(".next/standalone/package.json", '{"name":"stage-fixture","scripts":{"install":"exit 1"}}');
	write(".next/standalone/.next/server/manifest.json");
	write(".next/standalone/.next/static/asset.js", "standalone static");
	write(".next/standalone/public/asset.txt", "standalone public");
	write(".next/standalone/core-plugins/core.cjs", "standalone plugins");
	write(".next/standalone/scripts/plugin-loader.cjs");
	write(".next/standalone/node_modules/helper/index.js", "module.exports = 'sibling resolves';");
	write(".next/standalone/node_modules/@scope/top/index.js", "module.exports = require('helper');");
	for (const name of DSH_RUNTIME_FILES) {
		write("runtime/dsh/" + name, "pinned " + name);
		write(".next/dsh/" + name, "pinned " + name);
	}
	const nodeBytes = "Node binary placeholder; do not execute";
	const node = write(".next/dsh/" + nodeName, nodeBytes, 0o755);
	const runningNode = write("test-host-node", nodeBytes);
	// Size-bounded substitute for process.execPath in dedicated fixture
	// processes. The stager has no test flags or alternate input paths.
	const preload = "data:text/javascript," + encodeURIComponent(
		"Object.defineProperty(process,'execPath',{value:" + JSON.stringify(runningNode) + "})",
	);
	if (process.platform !== "win32") fs.chmodSync(node, 0o700);
	write(".next/dsh/LICENSE-node", "Copyright Node.js contributors");
	write(".next/dsh/node_modules/runtime/index.js");
	write("data/raw-user-fixture.json", "private data outside the curated inputs");
	pinnedInputs ??= new Map(FIRST_RUN_SOURCE_PATHS.map(name => [name, fs.readFileSync(new URL("../" + name, import.meta.url))]));
	for (const [name, bytes] of pinnedInputs) write(name, bytes);
	const stage = path.join(repo, "scripts", "stage-tauri-resources.mjs");
	const command = bundled ? [stage] : ["--import", preload, stage];
	if (bundled) {
		const hostNode = fs.realpathSync(process.execPath);
		fs.copyFileSync(hostNode, node, fs.constants.COPYFILE_FICLONE);
		if (process.platform !== "win32") fs.chmodSync(node, 0o700);
		const parent = path.dirname(hostNode);
		const realLicense = [path.join(parent, "LICENSE"), path.join(parent, "..", "LICENSE")]
			.find(name => fs.existsSync(name) && fs.readFileSync(name).includes("Copyright Node.js contributors"));
		// The cloud's real executable is distributed without its license
		// next to it. In that case keep the clearly synthetic fixture
		// notice, not a production packaging attestation. The real Node
		// binary and both first-run MIT notices are still tested bytewise.
		if (realLicense) write(".next/dsh/LICENSE-node", fs.readFileSync(realLicense));
		else write(".next/dsh/LICENSE-node", "Synthetic test fixture only\nCopyright Node.js contributors");
	}
	return {
		work, repo, node, runningNode, output, write,
		run(...args: string[]) {
			// A foreign cwd cannot redirect either source or destination.
			const result = spawnSync(process.execPath, [...command, ...args], {
				cwd: work,
				env: fixtureEnvironment(work),
				encoding: "utf8",
				timeout: stageTimeout,
			});
			assert.ifError(result.error);
			return result;
		},
		async compete() {
			const child = spawn(process.execPath, command, { cwd: work, env: fixtureEnvironment(work), stdio: "ignore", windowsHide: true });
			const [status, signal] = await once(child, "close");
			assert.equal(signal, null);
			return status;
		},
		nextContents() { return fs.readdirSync(path.join(repo, ".next")).sort(); },
		alias(target: string) {
			const alias = path.join(repo, ".next/standalone/.next/node_modules/@scope/top-testhash");
			fs.mkdirSync(path.dirname(alias), { recursive: true });
			fs.symlinkSync(target, alias, junction);
			return alias;
		},
	};
}

test("stages the exact installed layout; normalizes an installer-safe Next package alias without touching sources", t => {
	const f = fixture(t);
	const alias = f.alias(path.join(f.repo, ".next/standalone/node_modules/@scope/top"));
	const sourceLink = fs.readlinkSync(alias);
	const sourceMode = fs.statSync(f.node).mode;
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(f.nextContents(), ["dsh", "standalone", "tauri-resources"]);
	assert.deepEqual(fs.readdirSync(path.join(f.output, "server")).sort(), ["dsh", "first-run", "standalone", "tauri-service-bridge.cjs"]);
	for (const [name, expected] of [
		["standalone/.next/static/asset.js", "standalone static"],
		["standalone/public/asset.txt", "standalone public"],
		["standalone/core-plugins/core.cjs", "standalone plugins"],
		["dsh/worker.ts", "pinned worker.ts"],
		["dsh/package-lock.json", "pinned package-lock.json"],
		["dsh/LICENSE-node", "Copyright Node.js contributors"],
		["dsh/" + nodeName, "Node binary placeholder; do not execute"],
	] as const) {
		assert.equal(fs.readFileSync(path.join(f.output, "server", name), "utf8"), expected);
	}
	const installedSource = path.join(f.output, "server", "standalone");
	const installedAlias = path.join(installedSource, ".next/node_modules/@scope/top-testhash");
	assert.equal(fs.lstatSync(installedAlias).isSymbolicLink(), false);
	const require = createRequire(path.join(installedSource, "server.js"));
	assert.equal(require(path.join(installedAlias, "index.js")), "sibling resolves");
	assert.equal(fs.readlinkSync(alias), sourceLink);
	assert.equal(fs.statSync(f.node).mode, sourceMode);
	assert.equal(fs.existsSync(path.join(installedSource, "data")), false);
	const firstRun = path.join(f.output, "server/first-run");
	assert.deepEqual(fs.readdirSync(firstRun).sort(), ["LICENSE", "control.mjs", "first-run.lock.json", "node_modules", "owned-worker.mjs", "package.json", "src"]);
	assert.deepEqual(fs.readdirSync(path.join(firstRun, "node_modules")).sort(), ["typebox", "zod"]);
	assert.equal(fs.existsSync(path.join(firstRun, "tests")), false);
	assert.equal(fs.existsSync(path.join(firstRun, "src-tauri")), false);
	assert.equal(fs.existsSync(path.join(firstRun, "data")), false);
	if (process.platform !== "win32") {
		assert.equal(fs.statSync(path.join(f.output, "server/dsh", nodeName)).mode & 0o777, 0o755);
		assert.equal(fs.statSync(path.join(f.output, "server")).mode & 0o777, 0o755);
		assert.equal(fs.statSync(f.output).mode & 0o777, 0o700);
	}
});

test("rejects missing worker, license, uncurated static assets, or a stale DSH lock", t => {
	for (const name of [".next/dsh/worker.ts", ".next/dsh/LICENSE-node", ".next/standalone/.next/static", "runtime/dsh/package-lock.json"]) {
		const f = fixture(t);
		if (name.startsWith("runtime/")) f.write(name, "changed checkout lock");
		else fs.rmSync(path.join(f.repo, name), { recursive: true });
		const result = f.run();
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /Missing|does not match/);
		assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
	}
});

test("rejects external, broken, or nested Next aliases without leaving an output or scratch tree", t => {
	for (const name of ["escaped", "broken", "nested"]) {
		const f = fixture(t);
		const target = name === "escaped" ? path.join(f.work, "external") :
			path.join(f.repo, ".next/standalone/node_modules", name === "nested" ? "parent/node_modules/pkg" : "not-present");
		fs.mkdirSync(target, { recursive: true });
		f.alias(target);
		if (name === "broken") fs.rmdirSync(target);
		const result = f.run();
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /external module|Missing or redirected/);
		assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
	}
});

test("fails closed on non-package symlinks, hard links, and private build entries", t => {
	for (const kind of ["unknown-link", "hardlink", "private", "standalone-cache", "runtime-home"]) {
		const f = fixture(t);
		const publicDir = path.join(f.repo, ".next/standalone/public");
		const unrelated = f.write("data/unrelated.txt", "outside marker; never package");
		if (kind === "unknown-link") fs.symlinkSync(publicDir, path.join(f.repo, ".next/standalone/unknown-link"), junction);
		else if (kind === "hardlink") fs.linkSync(unrelated, path.join(publicDir, "zzz-hardlink"));
		else if (kind === "private") f.write(".next/standalone/public/.env.local", "fixture-only secret");
		else if (kind === "standalone-cache") f.write(".next/standalone/.next/cache/runtime.json", "fixture-only record");
		else f.write(".next/dsh/home/record.json", "fixture-only record");
		const result = f.run();
		assert.equal(result.status, 1, result.stdout);
		assert.doesNotMatch(result.stderr, /fixture-only|outside marker/);
		assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
		assert.equal(fs.readFileSync(unrelated, "utf8"), "outside marker; never package");
	}
});

test("never overwrites, removes or redirects output, and rejects alternate command paths", t => {
	const f = fixture(t);
	const unrelated = path.join(f.work, "keep");
	const marker = path.join(unrelated, "marker.txt");
	fs.mkdirSync(unrelated);
	fs.writeFileSync(marker, "unchanged");
	const alternate = f.run("--out", unrelated);
	assert.equal(alternate.status, 1, alternate.stdout);
	assert.match(alternate.stderr, /paths are fixed/);
	assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
	fs.symlinkSync(unrelated, f.output, junction);
	const result = f.run();
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /already exists/);
	assert.equal(fs.lstatSync(f.output).isSymbolicLink(), true);
	assert.equal(fs.readFileSync(marker, "utf8"), "unchanged");
	assert.deepEqual(fs.readdirSync(unrelated), ["marker.txt"]);
});

test("two concurrent runs cannot overwrite the completed payload", { timeout: stageTimeout }, async t => {
	const f = fixture(t);
	const outcomes = await Promise.all([f.compete(), f.compete()]);
	assert.deepEqual(outcomes.sort(), [0, 1]);
	assert.deepEqual(f.nextContents(), ["dsh", "standalone", "tauri-resources"]);
	assert.equal(fs.readFileSync(path.join(f.output, "server/dsh/worker.ts"), "utf8"), "pinned worker.ts");
});

test("refuses a different Node executable even if size and license match", t => {
	const f = fixture(t);
	const different = fs.readFileSync(f.runningNode);
	different[0] = 0x62;
	fs.writeFileSync(f.runningNode, different);
	const result = f.run();
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /does not match this process/);
	assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
});

test("refuses a non-executable bundled Node on POSIX", { skip: process.platform === "win32" }, t => {
	const f = fixture(t);
	fs.chmodSync(f.node, 0o644);
	const result = f.run();
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /not executable/);
	assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
});

test("refuses missing, modified or redirected first-run sources and mismatched dependency locks", t => {
	for (const kind of ["missing", "changed-code", "changed-worker", "changed-vendor", "redirect", "hardlink", "lock"]) {
		const f = fixture(t);
		if (kind === "missing") {
			fs.unlinkSync(path.join(f.repo, "node_modules/typebox/build/value/index.mjs"));
		} else if (kind === "changed-code") {
			const file = path.join(f.repo, "src/server/legacy-first-run-control.ts");
			const bytes = fs.readFileSync(file);
			bytes[0] = 0x20; // Same-length change; the snapshot check is not a size check.
			fs.writeFileSync(file, bytes);
		} else if (kind === "changed-worker") {
			const file = path.join(f.repo, "scripts/tauri-first-run-owned-worker.mjs");
			const bytes = fs.readFileSync(file);
			bytes[0] = 0x20;
			fs.writeFileSync(file, bytes);
		} else if (kind === "changed-vendor") {
			const file = path.join(f.repo, "node_modules/zod/LICENSE");
			const bytes = fs.readFileSync(file);
			bytes[0] = bytes[0] === 0x61 ? 0x62 : 0x61;
			fs.writeFileSync(file, bytes);
		} else if (kind === "redirect") {
			const original = path.join(f.repo, "node_modules/zod/v4/classic");
			const saved = path.join(f.work, "unrelated-closure-directory");
			fs.renameSync(original, saved);
			fs.symlinkSync(saved, original, junction);
		} else if (kind === "hardlink") {
			const file = path.join(f.repo, "node_modules/zod/index.js");
			fs.linkSync(file, path.join(f.work, "outside-hardlink.js"));
		} else {
			const file = path.join(f.repo, "package-lock.json");
			const lock = JSON.parse(fs.readFileSync(file, "utf8"));
			lock.packages["node_modules/zod"].integrity = "wrong synthetic integrity";
			fs.writeFileSync(file, JSON.stringify(lock));
		}
		const result = f.run();
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /Missing|differs from the reviewed (?:closure|source)|do not match their reviewed locks/);
		assert.doesNotMatch(result.stderr, /wrong synthetic integrity|unrelated-closure-directory/);
		assert.deepEqual(f.nextContents(), ["dsh", "standalone"]);
	}
});

test("rejects extra candidate first-run directories instead of merging or removing them", t => {
	for (const name of [".next/first-run/unreviewed.mjs", ".next/standalone/first-run/unreviewed.mjs"]) {
		const f = fixture(t);
		const source = f.write(name, "unowned synthetic input");
		const result = f.run();
		assert.equal(result.status, 1);
		assert.match(result.stderr, /prebuilt first-run input|uncurated repository entry/);
		assert.equal(fs.existsSync(f.output), false);
		assert.equal(fs.readFileSync(source, "utf8"), "unowned synthetic input");
		assert.equal(f.nextContents().some(name => name.startsWith(".tauri-stage-")), false);
	}
});

const hex = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function runPrivateLoadProbe(node: string, root: string, empty: string, verify: boolean) {
	// Test-side read-only verifier, not a product sandbox or installed
	// authentication mechanism. No owner, profile or operation is supplied.
	const program = `
		import assert from "node:assert/strict";
		import fs from "node:fs";
		import {createHash} from "node:crypto";
		import {registerHooks} from "node:module";
		import path from "node:path";
		import {fileURLToPath, pathToFileURL} from "node:url";
		const root = ${JSON.stringify(root)};
		const lock = JSON.parse(fs.readFileSync(path.join(root, "first-run.lock.json"), "utf8"));
		try {
			assert(lock.entry === "control.mjs" && lock.worker === "owned-worker.mjs" && lock.version === 1);
			const relative = full => path.relative(root, full).split(path.sep).join("/");
			if (${verify}) {
				for (const [name, expected] of Object.entries(lock.files)) {
					const file = path.join(root, name);
					assert(fs.lstatSync(file).isFile() && fs.lstatSync(file).nlink === 1);
					assert(relative(fs.realpathSync(file)) === name);
					assert(createHash("sha256").update(fs.readFileSync(file)).digest("hex") === expected);
				}
			}
			const expected = Object.keys(lock.files).filter(name =>
				name !== lock.worker && /\\.(?:mjs|js|ts)$/u.test(name)).sort();
			const loaded = new Set();
			const hook = registerHooks({
				load(url, context, next) {
					if (url.startsWith("file:")) {
						const name = relative(fileURLToPath(url));
						assert(expected.includes(name));
						loaded.add(name);
					}
					return next(url, context);
				},
			});
			const module = await import(pathToFileURL(path.join(root, lock.entry)).href);
			hook.deregister();
			assert.deepEqual(Object.keys(module), ["servePrivateFirstRunControl"]);
			assert.equal(typeof module.servePrivateFirstRunControl, "function");
			assert.deepEqual([...loaded].sort(), expected);
			const worker = await import(pathToFileURL(path.join(root, lock.worker)).href);
			assert.deepEqual(Object.keys(worker), []);
			process.stdout.write("private module loaded: " + loaded.size + "\\n");
		} catch {
			process.stderr.write("first-run closure rejected\\n");
			process.exitCode = 1;
		}
	`;
	return spawnSync(node, ["--permission", "--allow-fs-read=" + root, "--input-type=module", "-e", program], {
		cwd: empty,
		env: fixtureEnvironment(empty),
		encoding: "utf8", timeout: 16_000, windowsHide: true,
	});
}

function detachedFirstRun(t: TestContext) {
	const f = fixture(t, true);
	const staged = f.run();
	assert.equal(staged.status, 0, staged.stderr);

	const install = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "lh-first-run-installed-"));
	t.after(() => fs.rmSync(install, { recursive: true, force: true }));
	const root = path.join(install, "first-run");
	const node = path.join(install, nodeName);
	const empty = path.join(install, "unpopulated");
	fs.mkdirSync(empty);
	fs.renameSync(path.join(f.output, "server/first-run"), root);
	fs.renameSync(path.join(f.output, "server/dsh", nodeName), node);
	fs.renameSync(path.join(f.output, "server/dsh/LICENSE-node"), path.join(install, "LICENSE-node"));
	fs.renameSync(f.repo, path.join(f.work, "inaccessible-original-build-path"));
	return { install, root, node, empty };
}

test("the real bundled Node imports only the detached read-only closure, and refuses it when incomplete or altered", {
	skip: process.platform !== "linux", // Native package execution is only witnessed on Linux here.
	timeout: 55_000,
}, t => {
	const { install, root, node, empty } = detachedFirstRun(t);
	const lock = JSON.parse(fs.readFileSync(path.join(root, "first-run.lock.json"), "utf8"));
	assert.equal(lock.sourceLockSha256, hex(fs.readFileSync(new URL("../package-lock.json", import.meta.url))));
	assert.deepEqual(Object.keys(lock.dependencies).sort(), ["typebox", "zod"]);
	assert.equal(typeof lock.dependencies.zod.integrity, "string");
	assert.equal(typeof lock.dependencies.typebox.integrity, "string");
	assert.ok(fs.readFileSync(path.join(root, "LICENSE"), "utf8").includes("GNU AFFERO GENERAL PUBLIC LICENSE"));
	for (const file of ["node_modules/zod/LICENSE", "node_modules/typebox/license"]) {
		assert.ok(fs.readFileSync(path.join(root, file), "utf8").includes("MIT License"));
	}

	const good = runPrivateLoadProbe(node, root, empty, true);
	assert.equal(good.status, 0, good.stderr);
	assert.equal(good.stderr, "");
	assert.equal(good.stdout, "private module loaded: 788\n");
	assert.deepEqual(fs.readdirSync(empty), []);
	assert.equal(fs.existsSync(path.join(install, "node_modules")), false);

	const worker = path.join(root, lock.worker);
	const workerBytes = fs.readFileSync(worker);
	assert.equal(hex(workerBytes), lock.files[lock.worker]);
	fs.writeFileSync(worker, Buffer.concat([workerBytes, Buffer.from("\n// synthetic worker alteration\n")]));
	const damagedWorker = runPrivateLoadProbe(node, root, empty, true);
	assert.equal(damagedWorker.status, 1);
	assert.equal(damagedWorker.stdout, "");
	assert.equal(damagedWorker.stderr, "first-run closure rejected\n");
	fs.writeFileSync(worker, workerBytes);

	// A missing dependency is refused by actual module resolution, not
	// just by prechecking the stage. No fallback to source node_modules.
	const required = path.join(root, "node_modules/zod/index.js");
	const original = fs.readFileSync(required);
	fs.unlinkSync(required);
	const missing = runPrivateLoadProbe(node, root, empty, false);
	assert.equal(missing.status, 1);
	assert.equal(missing.stdout, "");
	assert.equal(missing.stderr, "first-run closure rejected\n");
	fs.writeFileSync(required, original);

	// Alter valid module bytes: the explicit test-side integrity check
	// must refuse to import them, even though they are still valid JS.
	fs.writeFileSync(required, Buffer.concat([original, Buffer.from("\n// synthetic alteration\n")]));
	const tampered = runPrivateLoadProbe(node, root, empty, true);
	assert.equal(tampered.status, 1);
	assert.equal(tampered.stdout, "");
	assert.equal(tampered.stderr, "first-run closure rejected\n");
	fs.unlinkSync(required);
	const external = path.join(install, "outside-copy.mjs");
	fs.writeFileSync(external, original);
	fs.symlinkSync(external, required);
	const redirected = runPrivateLoadProbe(node, root, empty, true);
	assert.equal(redirected.status, 1);
	assert.equal(redirected.stdout, "");
	assert.equal(redirected.stderr, "first-run closure rejected\n");
	assert.deepEqual(fs.readdirSync(empty), []);
});

// Only a synthetic owner peer for this test: stdlib socketpair provides a
// real, private, anonymous duplex descriptor without binding any address.
// The child runs the actual installed Node/worker, not a test worker.
const ownerPeer = String.raw`
import json, pathlib, socket, subprocess, sys, tempfile

node, first_run, cwd = map(pathlib.Path, sys.argv[1:])
worker = first_run / "owned-worker.mjs"
inspect = b'{"version":1,"op":"inspect"}\n'
skip = b'{"version":1,"op":"skip"}\n'
product = "io.github.ericwang1358.learnharness.dsh"
def answer(**result):
    return json.dumps(dict(version=1, **result), separators=(",", ":")).encode() + b"\n"

def probe(profile, intent, *, sever=0, wrong=0, deny=0, extra=False):
    local, inherited = socket.socketpair()
    with local, inherited:
        local.settimeout(9)
        command = [node, worker] + (["unexpected-argument"] if extra else [])
        child = subprocess.Popen(command, cwd=cwd, env={}, stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=inherited)
        inherited.close()
        try:
            try:
                child.stdin.write(intent)
                child.stdin.close()
            except BrokenPipeError:
                pass
            checks = []
            terminal = False
            while True:
                first = local.recv(1)
                if not first:
                    break
                second = local.recv(1)
                assert first == b"\x01" and len(second) == 1
                number = second[0]
                if number == 0:
                    terminal = True
                    local.shutdown(socket.SHUT_WR)
                    assert local.recv(1) == b""
                    break
                assert number == len(checks) + 1 and number <= 4
                checks.append(number)
                if number == sever:
                    if number == 3:
                        assert len(list(profile.iterdir())) == 1
                        assert not (profile / "legacy-archive").exists()
                    if number == 4:
                        assert (profile / "legacy-archive").is_file()
                    local.shutdown(socket.SHUT_RDWR)
                    break
                allowed = int(number != deny)
                payload = str(profile).encode() if number == 1 and allowed else b""
                count = number + 1 if number == wrong else number
                local.sendall(bytes([1, count, allowed]) + len(payload).to_bytes(2, "big"))
                if payload:
                    # Allow the real worker to receive one grant fragmented.
                    local.sendall(payload[:9])
                    local.sendall(payload[9:])
            status = child.wait(timeout=11)
            return status, child.stdout.read(129), checks, terminal
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=3)
            child.stdout.close()

def fresh(parent, case):
    root = parent / case / product / "learning-profile"
    root.mkdir(parents=True)
    return root

with tempfile.TemporaryDirectory(prefix="synthetic-owned-worker-", dir=cwd.parent) as path:
    parent = pathlib.Path(path)
    sample = fresh(parent, "sample")
    assert probe(sample, inspect) == (0, answer(op="state", state="undecided"), [1, 2], True)
    assert list(sample.iterdir()) == []
    assert probe(sample, skip) == (0, answer(op="skipped", changed=True), [1, 2, 3, 4], True)
    slot = sample / "legacy-archive"
    assert slot.read_bytes() == b'{"kind":"skipped","version":1}\n'
    inode = slot.stat().st_ino
    assert probe(sample, inspect) == (0, answer(op="state", state="skipped"), [1, 2], True)
    assert probe(sample, skip) == (0, answer(op="skipped", changed=False), [1, 2, 3], True)
    assert slot.stat().st_ino == inode

    refused = fresh(parent, "refused")
    for intent in [b'{"version":1,"op":"import"}\n', skip + inspect, skip[:-1]]:
        assert probe(refused, intent) == (0, answer(op="error", code="invalid-request"), [], True)
    assert probe(refused, skip, extra=True) == (2, b"", [], False)
    assert probe(refused, skip, deny=1) == (0, answer(op="error", code="lease-unavailable"), [1], True)
    assert probe(refused, skip, wrong=1) == (2, b"", [1], False)
    assert list(refused.iterdir()) == []

    interrupted = fresh(parent, "interrupted")
    assert probe(interrupted, skip, sever=3) == (0, b"", [1, 2, 3], False)
    assert list(interrupted.iterdir()) == []
    assert probe(interrupted, inspect) == (0, answer(op="state", state="undecided"), [1, 2], True)

    unknown = fresh(parent, "unknown")
    assert probe(unknown, skip, sever=4) == (0, b"", [1, 2, 3, 4], False)
    # Ambiguous ACK: resolve only with a new inspect, not automatic replay.
    assert probe(unknown, inspect) == (0, answer(op="state", state="skipped"), [1, 2], True)

    with (parent / "ordinary-log").open("wb") as log:
        blocked = subprocess.run([node, worker], input=skip, stdout=subprocess.PIPE,
                                 stderr=log, cwd=cwd, env={}, timeout=5)
    assert blocked.returncode == 2 and blocked.stdout == b""
    assert (parent / "ordinary-log").read_bytes() == b""
print("owned worker: fixed private rounds verified")
`;

test("the actual staged Unix owner worker permits only the fixed private first-run rounds", {
	skip: process.platform !== "linux" || !fs.existsSync("/usr/bin/python3"),
	timeout: 60_000,
}, t => {
	const { root, node, empty } = detachedFirstRun(t);
	const run = spawnSync("/usr/bin/python3", ["-I", "-c", ownerPeer, node, root, empty], {
		cwd: empty,
		env: fixtureEnvironment(empty),
		timeout: 48_000,
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(run.status, 0, run.error?.message ?? run.stderr);
	assert.equal(run.stderr, "");
	assert.equal(run.stdout, "owned worker: fixed private rounds verified\n");
	assert.deepEqual(fs.readdirSync(empty), []);
});
