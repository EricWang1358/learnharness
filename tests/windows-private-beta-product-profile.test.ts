import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path, { win32 } from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

const source = fs.readFileSync(new URL("../electron/windows-private-beta-product-profile.cjs", import.meta.url), "utf8");
const system = "C:\\Windows\\System32";
const psHome = win32.join(system, "WindowsPowerShell", "v1.0");
const ps = win32.join(psHome, "powershell.exe");
const security = win32.join(psHome, "Modules", "Microsoft.PowerShell.Security");
const manifest = win32.join(security, "Microsoft.PowerShell.Security.psd1");
const systemDlls: [string, string] = [win32.join(system, "kernel32.dll"), win32.join(system, "ntdll.dll")];
const appData = "C:\\Users\\Synthetic [QA]'$;\\AppData\\Roaming";
const productLeaf = "LearnHarness DSH Private Beta";
const product = win32.join(appData, productLeaf);
const markerName = ".learnharness-dsh-private-beta-product-profile-v1";
const marker = win32.join(product, markerName);
const markerBytes = Buffer.from("learnharness-dsh-private-beta-product-profile-v1\n");
const oldLeaves = ["LearnHarness", "LearnHarness DSH Beta", "LearnHarness DSH First-Hop QA", "LearnHarness DSH Manual First-Hop QA"] as const;
const oldMarkers = [".learnharness-dsh-private-beta-v1", "FIRST-HOP-RESULT.json"];
const parentHash = "1".repeat(64), directoryHash = "2".repeat(64), markerHash = "3".repeat(64);
const full = 0x1f01ff;
const parentAces = ["u 3 " + full, "a 19 " + full, "s 19 " + full, "x 0 1048608", "x 3 1179817"];
const directoryAces = ["u 3 " + full, "s 3 " + full, "a 3 " + full];
const markerAces = ["u 16 " + full, "a 16 " + full, "s 16 " + full];
const refused = /^Error: The Windows private beta product profile could not be verified\.$/u;
const initFs = { bigint: true } as const;

type Phase = "preflight" | "create" | "root" | "open";
type Receipt = Readonly<{ userData: string; created: boolean; revalidate(): true }>;
type State = {
	phaseFailure?: Phase;
	malformed?: Phase;
	noParentOwner?: boolean;
	substituteKnownFolder?: boolean;
	parent?: string[];
	folder?: string[];
	file?: string[];
	unprotectedFolder?: boolean;
	protectedFile?: boolean;
	competingCreate?: boolean;
	nonemptyCreate?: boolean;
	volumeMismatch?: string;
	systemModules?: string[];
};
type Proof = { status: number | null; signal: null | string; stdout: Buffer; stderr: Buffer };
type SpawnConfig = {
	cwd: string; windowsHide: boolean; shell: boolean; stdio: string[]; input: Buffer;
	env: Record<string, string>; timeout: number; maxBuffer: number; killSignal: string;
};
const response = (status: number, text = ""): Proof => ({
	status, signal: null, stdout: Buffer.from(text), stderr: Buffer.alloc(0),
});
function lines(role: string, protectedFlag: number, hash: string, rules: string[]) {
	return [role + " " + protectedFlag + " " + hash + " " + rules.length, ...rules];
}

function fixture(t: TestContext, state: State = {}) {
	// Real reads, writes, fsyncs, fstat and inode/size checks in a disposable
	// test tree. Only Windows drive spelling and all PowerShell/ACL evidence
	// are synthetic. There is no native child or opened user profile.
	const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "lh-win-product-profile-synthetic-")));
	t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
	const rootDisk = path.join(scratch, "C");
	function map(dos: string) {
		assert.ok(/^C:\\/u.test(dos) && win32.normalize(dos) === dos, "test paths stay on the fixture's fake system drive");
		return path.join(rootDisk, ...dos.slice(3).split("\\").filter(Boolean));
	}
	const calls: Phase[] = [];
	const metadata: string[] = [];
	const opens: Array<{ dos: string; flags: number }> = [];
	const writes: string[] = [];
	const reads: Array<{ dos: string; size: number }> = [];
	const descriptors = new Map<number, string>();
	const known = new Set([...oldMarkers.map(name => win32.join(product, name)), product, marker]);
	let cwd = appData;
	for (const start of [appData, security]) {
		cwd = start;
		while (true) {
			known.add(cwd);
			const parent = win32.dirname(cwd);
			if (parent === cwd) break;
			cwd = parent;
		}
	}
	fs.mkdirSync(map(appData), { recursive: true });
	fs.mkdirSync(map(security), { recursive: true });
	for (const entry of [ps, manifest, ...systemDlls]) {
		known.add(entry);
		fs.writeFileSync(map(entry), "inactive system image fixture");
	}
	// Plant unrelated older app/QA roots: no inspect/read/write is permitted
	// through the product capability even though they exist beside it.
	for (const name of oldLeaves) {
		const legacy = map(win32.join(appData, name));
		fs.mkdirSync(legacy);
		fs.writeFileSync(path.join(legacy, "preserve.txt"), "untouched fixture");
	}
	function seed(content: string | Buffer = markerBytes) {
		fs.mkdirSync(map(product));
		fs.writeFileSync(map(marker), content);
	}
	const mockedFs = {
		constants: fs.constants,
		lstatSync(dos: string, { bigint, throwIfNoEntry = true }: { bigint: boolean; throwIfNoEntry?: boolean }) {
			assert.equal(bigint, true);
			assert.ok(known.has(dos), "only fixed fixture paths can be inspected: " + dos);
			metadata.push(dos);
			const info = fs.lstatSync(map(dos), { bigint: true, throwIfNoEntry });
			if (info && state.volumeMismatch === dos) info.dev += 1n;
			return info;
		},
		realpathSync: { native(dos: string) {
			assert.ok(known.has(dos));
			assert.equal(fs.realpathSync.native(map(dos)), map(dos), "the verifier must never resolve a redirect");
			return dos;
		} },
		opendirSync(dos: string) {
			assert.equal(dos, product);
			return fs.opendirSync(map(dos));
		},
		openSync(dos: string, flags: number, mode?: number) {
			assert.equal(dos, marker, "no historical marker or application data is ever opened");
			opens.push({ dos, flags });
			const fd = fs.openSync(map(dos), flags, mode);
			descriptors.set(fd, dos);
			return fd;
		},
		fstatSync(fd: number, config: { bigint: true }) {
			assert.equal(descriptors.get(fd), marker);
			return fs.fstatSync(fd, config);
		},
		writeFileSync(fd: number, bytes: Buffer) {
			const dos = descriptors.get(fd);
			assert.equal(dos, marker);
			assert.deepEqual(bytes, markerBytes);
			writes.push(marker);
			fs.writeFileSync(fd, bytes);
		},
		fsyncSync(fd: number) {
			assert.equal(descriptors.get(fd), marker);
			fs.fsyncSync(fd);
		},
		readSync(fd: number, bytes: Buffer, offset: number, size: number, position: number) {
			assert.equal(descriptors.get(fd), marker);
			assert.equal(size, markerBytes.length + 1);
			reads.push({ dos: marker, size });
			return fs.readSync(fd, bytes, offset, size, position);
		},
		closeSync(fd: number) {
			assert.equal(descriptors.get(fd), marker);
			fs.closeSync(fd);
			descriptors.delete(fd);
		},
	};
	let commands = "";
	const child = { spawnSync(exe: string, args: string[], config: SpawnConfig): Proof {
		assert.equal(exe, ps);
		assert.equal(config.cwd, system);
		assert.deepEqual({ ...config.env }, { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", PATH: system, PSModulePath: win32.join(psHome, "Modules") });
		assert.equal(config.shell, false);
		assert.equal(config.windowsHide, true);
		assert.deepEqual([...config.stdio], ["pipe", "pipe", "pipe"]);
		assert.equal(config.killSignal, "SIGKILL");
		assert.ok(config.timeout <= 4_000 && config.timeout > 0);
		assert.ok(config.maxBuffer <= 8_192 && config.maxBuffer > 0);
		assert.equal(args.length, 5);
		assert.deepEqual([...args.slice(0, 4)], ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
		assert.ok(args.join(" ").length < 32_000);
		const encoded = args[4];
		assert.ok(typeof encoded === "string");
		const code = Buffer.from(encoded, "base64").toString("utf16le");
		assert.ok(!commands || commands === code, "the script is constant regardless of phase");
		commands = code;
		assert.ok(code.includes("$profileLeaf = '" + productLeaf + "'") && code.includes("$productMarker = '" + markerName + "'"));
		assert.match(code, /GetFolderPath\(\[Environment\+SpecialFolder\]::ApplicationData, \[Environment\+SpecialFolderOption\]::DoNotVerify\)/u);
		assert.match(code, /Microsoft\.PowerShell\.Security\\Get-Acl -LiteralPath \$target/u);
		assert.match(code, /\$PSVersionTable\.PSEdition -cne 'Desktop'[\s\S]+LanguageMode -cne 'FullLanguage'/u);
		assert.match(code, /DefinePInvokeMethod\('Create', 'kernel32\.dll', 'CreateDirectoryW'/u);
		assert.match(code, /'D:P\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)/u);
		assert.doesNotMatch(code, /\$env:|Invoke-Expression|ExecutionPolicy|Add-Type|ScriptBlock::Create|\r/u);
		for (const name of oldLeaves.slice(1)) assert.ok(!code.includes("'" + name + "'"));
		const [phase, hash, candidate, rest] = config.input.toString("utf8").split("\n");
		assert.equal(rest, undefined);
		assert.ok(phase === "preflight" || phase === "create" || phase === "root" || phase === "open");
		assert.equal(hash, phase === "preflight" ? "-" : parentHash);
		calls.push(phase);
		if (candidate !== appData || state.substituteKnownFolder || state.noParentOwner || state.phaseFailure === phase) return response(17);
		if (state.malformed === phase) return response(0, "P1 " + phase + "\nnon-protocol output");
		const parent = lines("P", 0, parentHash, state.parent ?? parentAces);
		if (phase === "preflight") return response(0, ["P1 preflight", ...parent].join("\n"));
		if (phase === "create") {
			if (state.competingCreate) {
				fs.mkdirSync(map(product)); // inert fixture for a racing CreateDirectoryW winner
				return response(17);
			}
			fs.mkdirSync(map(product)); // models ONLY the successful native result
			if (state.nonemptyCreate) fs.writeFileSync(map(marker), "unowned pre-existing input");
			return response(0, "P1 create\nOK");
		}
		const productInfo = fs.lstatSync(map(product));
		if (!productInfo.isDirectory() || productInfo.isSymbolicLink()) return response(17);
		const leaf = lines("L", state.unprotectedFolder ? 0 : 1, directoryHash, state.folder ?? directoryAces);
		if (phase === "root") return response(0, ["P1 root", ...parent, ...leaf].join("\n"));
		const markerInfo = fs.lstatSync(map(marker), { throwIfNoEntry: false });
		if (!markerInfo?.isFile() || markerInfo.isSymbolicLink()) return response(17);
		const file = lines("M", state.protectedFile ? 1 : 0, markerHash, state.file ?? markerAces);
		return response(0, ["P1 open", ...parent, ...leaf, ...file].join("\n"));
	} };
	function load() {
		const report = { excludeEnv: false, excludeNetwork: false, getReport() {
			assert.equal(this.excludeEnv, true);
			assert.equal(this.excludeNetwork, true);
			return { sharedObjects: state.systemModules ?? systemDlls };
		} };
		const process = { platform: "win32", arch: "x64", report, get env(): never { throw new Error("ambient environment inspected"); } };
		const fixtureModule = { exports: {} } as { exports: { PRODUCT_PROFILE_LEAF: string; openPrivateBetaProductProfile(path: string): Receipt } };
		const run = runInNewContext("(function(require,module,process){\n" + source + "\n})", { Buffer });
		run((name: string) => {
			if (name === "node:fs") return mockedFs;
			if (name === "node:child_process") return child;
			if (name === "node:path") return { win32 };
			throw new Error("unsupported fixture module");
		}, fixtureModule, process);
		assert.equal(fixtureModule.exports.PRODUCT_PROFILE_LEAF, productLeaf);
		assert.ok(Object.isFrozen(fixtureModule.exports));
		return (applicationPath = appData) => {
			try { return fixtureModule.exports.openPrivateBetaProductProfile(applicationPath); }
			finally {
				assert.equal(report.excludeEnv, false);
				assert.equal(report.excludeNetwork, false);
				assert.equal(descriptors.size, 0);
			}
		};
	}
	return { map, calls, opens, reads, writes, metadata, seed, load };
}

test("fresh creation and a second native launch reopen the same actual private marker without rewriting it", t => {
	const f = fixture(t);
	const first = f.load()();
	const old = fs.lstatSync(f.map(marker), initFs);
	assert.equal(first.userData, product);
	assert.equal(first.created, true);
	assert.deepEqual(f.calls, ["preflight", "create", "root", "open"]);
	assert.equal(first.revalidate(), true);
	assert.ok(Object.isFrozen(first));
	assert.equal(Object.getOwnPropertyDescriptor(first, "revalidate")?.enumerable, false);
	const initialOpen = f.opens[0];
	assert.ok(initialOpen && (initialOpen.flags & fs.constants.O_EXCL) !== 0);
	assert.equal(f.writes.length, 1);

	const second = f.load()();
	assert.equal(second.created, false);
	assert.equal(second.userData, product);
	assert.equal(second.revalidate(), true);
	assert.equal(f.calls.filter(phase => phase === "create").length, 1);
	assert.equal(f.writes.length, 1);
	assert.ok(f.reads.length === 4);
	const now = fs.lstatSync(f.map(marker), initFs);
	assert.equal(now.dev, old.dev);
	assert.equal(now.ino, old.ino);
	assert.equal(now.mtimeNs, old.mtimeNs);
	assert.deepEqual(fs.readFileSync(f.map(marker)), markerBytes);
	assert.deepEqual(fs.readdirSync(f.map(product)), [markerName], "future owners create their own child directories");
	for (const leaf of oldLeaves) assert.equal(fs.readFileSync(f.map(win32.join(appData, leaf, "preserve.txt")), "utf8"), "untouched fixture");
});

test("only the real Known Folder and OS-loaded System32 on the supported local drive may start", t => {
	for (const flags of [{ substituteKnownFolder: true }, { noParentOwner: true }, { systemModules: [systemDlls[0]] },
		{ systemModules: [...systemDlls, systemDlls[0]] }, { volumeMismatch: appData },
		{ parent: [...parentAces, "x 3 " + (0x1200a9 | 0x40)] }]) {
		const f = fixture(t, flags);
		assert.throws(f.load(), refused);
		assert.equal(f.calls.includes("create"), false);
		assert.equal(f.opens.length, 0);
	}
	const f = fixture(t);
	const open = f.load();
	const maxPlusOne = "C:\\" + "a".repeat(248 - productLeaf.length - markerName.length - 4);
	for (const invalid of ["\\\\server\\a\\Roaming", "\\\\?\\C:\\x", "C:\\x:alt", "C:\\x\\..\\Roaming", "D:\\x\\Roaming", maxPlusOne]) {
		assert.throws(() => open(invalid), refused);
	}
	assert.equal(f.calls.length, 0);
});

test("a racing successful OS create by another actor, or a nonempty new root, cannot be adopted", t => {
	for (const flags of [{ competingCreate: true }, { nonemptyCreate: true }]) {
		const f = fixture(t, flags);
		const open = f.load();
		assert.throws(open, refused);
		assert.ok(fs.existsSync(f.map(product)));
		assert.equal(f.opens.length, 0);
		assert.equal(f.writes.length, 0);
		assert.equal(f.calls.includes("open"), false);
	}
});

test("a foreign existing root or suspect protected/ordinary-inherited ACL refuses before marker content", t => {
	for (const flags of [{ unprotectedFolder: true }, { folder: [...directoryAces, "x 3 1179817"] },
		{ folder: ["u 19 " + full, ...directoryAces.slice(1)] }, { protectedFile: true },
		{ file: [...markerAces, "x 16 1179817"] }, { file: ["u 0 " + full, ...markerAces.slice(1)] },
		{ phaseFailure: "root" as const }, { volumeMismatch: product }]) {
		const f = fixture(t, flags);
		f.seed();
		assert.throws(f.load(), refused);
		assert.equal(f.opens.length, 0);
		assert.equal(f.calls.includes("create"), false);
	}
});

test("legacy beta stamps and QA results inside an otherwise valid product root are refused without opening either marker", t => {
	for (const name of oldMarkers) {
		const f = fixture(t);
		f.seed();
		const old = f.map(win32.join(product, name));
		fs.writeFileSync(old, "legacy fixture content");
		assert.throws(f.load(), refused);
		assert.equal(f.opens.length, 0);
		assert.equal(f.calls.includes("open"), false);
		assert.equal(fs.readFileSync(old, "utf8"), "legacy fixture content");
	}
});

test("no silent repair of absent, wrong, linked or oversized product marker", t => {
	for (const kind of ["absent", "equal-size-wrong", "oversized", "hardlink", "symlink", "directory"]) {
		const f = fixture(t);
		if (kind === "absent") fs.mkdirSync(f.map(product));
		if (kind === "equal-size-wrong") f.seed(Buffer.alloc(markerBytes.length, 0x78));
		if (kind === "oversized") f.seed(Buffer.alloc(markerBytes.length + 8192, 0x78));
		if (kind === "hardlink" || kind === "symlink") {
			fs.mkdirSync(f.map(product));
			const external = f.map(win32.join(appData, oldLeaves[0], "preserve.txt"));
			fs.writeFileSync(external, markerBytes);
			if (kind === "hardlink") fs.linkSync(external, f.map(marker));
			else {
				try { fs.symlinkSync(external, f.map(marker), "file"); }
				catch (error) {
					if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
					// A real NTFS reparse point without Windows Developer Mode.
					// The marker must be rejected by lstat before opening its target.
					fs.symlinkSync(path.dirname(external), f.map(marker), "junction");
					t.diagnostic("File symlink privilege unavailable. Tested an NTFS junction in the marker slot.");
				}
				assert.ok(fs.lstatSync(f.map(marker)).isSymbolicLink());
			}
		}
		if (kind === "directory") fs.mkdirSync(f.map(marker), { recursive: true });
		assert.throws(f.load(), refused);
		assert.equal(f.writes.length, 0);
		assert.equal(f.reads.length, kind === "equal-size-wrong" ? 1 : 0);
		assert.equal(f.calls.includes("create"), false);
	}
});

test("revalidate fails permanently if the root authorization or exact marker file identity is lost", t => {
	const state: State = {};
	const f = fixture(t, state);
	const lease = f.load()();
	const moved = path.join(f.map(product), "inert-saved-marker");
	fs.renameSync(f.map(marker), moved);
	fs.writeFileSync(f.map(marker), markerBytes);
	assert.throws(lease.revalidate, refused);
	fs.unlinkSync(f.map(marker));
	fs.renameSync(moved, f.map(marker));
	assert.throws(lease.revalidate, refused, "restoration does not un-revoke the old native receipt");

	const next = f.load()();
	assert.equal(next.created, false);
	state.noParentOwner = true;
	assert.throws(next.revalidate, refused);
	state.noParentOwner = false;
	assert.throws(next.revalidate, refused);
});

test("a redirected product root cannot reach an old app and a replaced root invalidates the native receipt", t => {
	const linked = fixture(t);
	const old = linked.map(win32.join(appData, oldLeaves[0]));
	fs.symlinkSync(old, linked.map(product), process.platform === "win32" ? "junction" : "dir");
	assert.throws(linked.load(), refused);
	assert.deepEqual(linked.calls, ["preflight"]);
	assert.equal(linked.opens.length, 0);
	assert.equal(fs.readFileSync(path.join(old, "preserve.txt"), "utf8"), "untouched fixture");

	const moved = fixture(t);
	const lease = moved.load()();
	const reads = moved.reads.length;
	fs.renameSync(moved.map(product), moved.map(product) + "-inert-old-root");
	moved.seed();
	assert.throws(lease.revalidate, refused);
	assert.equal(moved.reads.length, reads);
});

test("bad proof cannot write or reopen a half-created root", t => {
	const f = fixture(t, { malformed: "root" });
	assert.throws(f.load(), refused);
	assert.equal(fs.existsSync(f.map(product)), true);
	assert.equal(fs.existsSync(f.map(marker)), false);
	assert.equal(f.opens.length, 0);
});
