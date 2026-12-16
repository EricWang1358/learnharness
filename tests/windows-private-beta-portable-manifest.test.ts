import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { capturePrivateBetaPortableManifest as capture } from "../scripts/private-beta-portable-manifest.mjs";

const fixture = (t: TestContext) => {
	const home = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-portable-manifest-test-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const root = path.join(home, "win-unpacked");
	fs.mkdirSync(root);
	return { home, root };
};
const write = (root: string, name: string, value: string | Uint8Array = "x") =>
	fs.writeFileSync(path.join(root, name), value, { flag: "wx" });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const refused = (action: () => unknown, code: string) =>
	assert.throws(action, { code, message: "Private Beta portable manifest refused: " + code });

// This example intentionally has `a!note` before `a/resource` globally,
// despite `a/` being discovered first in a per-directory depth-first walk.
test("whole-tree v1 pins bytewise full paths, types, sizes, binary content and empty directories", t => {
	const { root, home } = fixture(t);
	const binary = Buffer.from([0, 2, 255, 7, 0]);
	fs.mkdirSync(path.join(root, "empty"));
	fs.mkdirSync(path.join(root, "a"));
	write(root, "a!note", "one");
	write(root, "Z", "");
	write(path.join(root, "a"), "resource", binary);
	const expected = sha([
		"learnharness/private-beta-portable-tree/v1",
		'["d",""]',
		`["f","Z",0,"${sha("")}"]`,
		'["d","a"]',
		`["f","a!note",3,"${sha("one")}"]`,
		`["f","a/resource",5,"${sha(binary)}"]`,
		'["d","empty"]',
		"",
	].join("\n"));
	const receipt = capture(root);
	assert.deepEqual(receipt, { version: 1, sha256: expected, bytes: 8, files: 3, directories: 2 });
	assert.ok(Object.isFrozen(receipt));
	const copied = path.join(home, "plain-copy");
	fs.cpSync(root, copied, { recursive: true });
	fs.utimesSync(path.join(copied, "Z"), new Date(1000), new Date(1000));
	assert.notEqual(fs.statSync(path.join(root, "Z"), { bigint: true }).ino, fs.statSync(path.join(copied, "Z"), { bigint: true }).ino);
	assert.deepEqual(capture(copied), receipt, "copy has different inode/time but the same portable content");
	const moved = path.join(home, "relocated");
	fs.renameSync(root, moved);
	assert.deepEqual(capture(moved), receipt, "directory location and name are not package identity");

	fs.renameSync(path.join(moved, "a!note"), path.join(moved, "a!renamed"));
	assert.notEqual(capture(moved).sha256, receipt.sha256, "same bytes under a new name are different");
	fs.renameSync(path.join(moved, "a!renamed"), path.join(moved, "a!note"));
	fs.writeFileSync(path.join(moved, "a!note"), "two");
	assert.notEqual(capture(moved).sha256, receipt.sha256, "same name and size need the same bytes");
	fs.writeFileSync(path.join(moved, "a!note"), "one");
	fs.rmdirSync(path.join(moved, "empty"));
	assert.notEqual(capture(moved).sha256, receipt.sha256, "losing an empty directory is a change");
	write(moved, "empty", "");
	assert.notEqual(capture(moved).sha256, receipt.sha256, "a zero-length file is not a directory");
});

test("preserve exact case even when there is no case alias", t => {
	const { root, home } = fixture(t);
	const other = path.join(home, "different-spelling");
	fs.mkdirSync(other);
	write(root, "lower.txt");
	write(other, "Lower.txt");
	assert.notEqual(capture(root).sha256, capture(other).sha256);
});

test("reject noncanonical roots and leaking diagnostics, not by cwd fallback", t => {
	const { root } = fixture(t);
	refused(() => capture("."), "UNSAFE_ROOT");
	refused(() => capture(root + path.sep), "UNSAFE_ROOT");
	refused(() => capture(path.parse(root).root), "UNSAFE_ROOT");
	refused(() => capture(path.join(root, "do-not-print-this-synthetic-path")), "UNREADABLE_OR_CHANGED");
});

test("reject both ends of links and multiply-linked content", async t => {
	await t.test("root or directory link", t => {
		const { root, home } = fixture(t);
		const link = path.join(home, "root-alias");
		fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
		refused(() => capture(link), "UNSAFE_ROOT");
		fs.symlinkSync(home, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
		refused(() => capture(root), "UNSAFE_ENTRY");
	});
	await t.test("file link", { skip: process.platform === "win32" }, t => {
		const { root, home } = fixture(t);
		write(home, "outside");
		fs.symlinkSync(path.join(home, "outside"), path.join(root, "file-link"));
		refused(() => capture(root), "UNSAFE_ENTRY");
	});
	await t.test("two in-tree hard links", t => {
		const { root } = fixture(t);
		write(root, "one");
		fs.linkSync(path.join(root, "one"), path.join(root, "two"));
		refused(() => capture(root), "UNSAFE_ENTRY");
	});
	await t.test("one in-tree name linked to outside", t => {
		const { root, home } = fixture(t);
		write(home, "outside");
		fs.linkSync(path.join(home, "outside"), path.join(root, "inside"));
		refused(() => capture(root), "UNSAFE_ENTRY");
	});
});

test("refuse nonportable actual filename spellings", { skip: process.platform !== "linux" }, async t => {
	for (const name of ["NUL.txt", "LPT¹.txt", "name.", "name ", "stream:alt", "a\\b", "line\nbreak", "e\u0301.txt"]) {
		await t.test(JSON.stringify(name), t => {
			const { root } = fixture(t);
			write(root, name);
			refused(() => capture(root), "UNSAFE_NAME");
		});
	}
	await t.test("invalid raw UTF-8 is never silently substituted", t => {
		const { root } = fixture(t);
		fs.writeFileSync(Buffer.concat([Buffer.from(root + "/"), Buffer.from([255])]), "fixture", { flag: "wx" });
		refused(() => capture(root), "UNSAFE_NAME");
	});
	await t.test("case-only collision even when the colliding entry types differ", t => {
		const { root } = fixture(t);
		fs.mkdirSync(path.join(root, "Name"));
		write(root, "name");
		refused(() => capture(root), "CASE_COLLISION");
	});
});

test("no hidden exclusions for its own receipts or desktop footprints", async t => {
	for (const name of ["private-beta-portable-manifest-v1.json", "QA-ONLY-NOT-FOR-DISTRIBUTION.json", "FIRST-HOP-RESULT.json", "desktop.ini"]) {
		await t.test(name, t => {
			const { root } = fixture(t);
			const nested = path.join(root, "nested");
			fs.mkdirSync(nested);
			write(nested, name);
			refused(() => capture(root), "FOREIGN_FOOTPRINT");
		});
	}
});

test("bounded depth, and ordinary file type/size before opening bytes", { skip: process.platform !== "linux" }, async t => {
	await t.test("depth", t => {
		const { root } = fixture(t);
		fs.mkdirSync(path.join(root, ...Array.from({ length: 65 }, () => "d")), { recursive: true });
		refused(() => capture(root), "LIMIT_EXCEEDED");
	});
	await t.test("sparse oversized file", t => {
		const { root } = fixture(t);
		write(root, "sparse", "");
		fs.truncateSync(path.join(root, "sparse"), 2 * 1024 ** 3 + 1);
		refused(() => capture(root), "LIMIT_EXCEEDED");
	});
	await t.test("named pipe", t => {
		const { root } = fixture(t);
		const result = spawnSync("mkfifo", [path.join(root, "pipe")], { timeout: 3000 });
		assert.equal(result.status, 0);
		refused(() => capture(root), "UNSAFE_ENTRY");
	});
});

test("refuse a file that changes while an actual verified descriptor is read", t => {
	const { root } = fixture(t);
	const file = path.join(root, "member");
	write(root, "member", "first bytes");
	const original = fs.readSync;
	const stamp = fs.lstatSync(file, { bigint: true });
	let changed = false;
	t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
		const result = original(fd, buffer, offset, length, position);
		const seen = fs.fstatSync(fd, { bigint: true });
		if (!changed && result > 0 && seen.dev === stamp.dev && seen.ino === stamp.ino) {
			changed = true;
			fs.appendFileSync(file, "!");
		}
		return result;
	});
	refused(() => capture(root), "TREE_CHANGED");
	assert.equal(changed, true);
});

test("recheck an earlier ordinary file after the next descriptor is read", t => {
	const { root } = fixture(t);
	write(root, "a", "original");
	write(root, "b", "next");
	const file = path.join(root, "a");
	const stamp = fs.lstatSync(path.join(root, "b"), { bigint: true });
	const original = fs.readSync;
	let changed = false;
	t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
		const result = original(fd, buffer, offset, length, position);
		const seen = fs.fstatSync(fd, { bigint: true });
		if (!changed && result > 0 && seen.dev === stamp.dev && seen.ino === stamp.ino) {
			changed = true;
			fs.writeFileSync(file, "replaced");
			fs.utimesSync(file, new Date(1000), new Date(1000));
		}
		return result;
	});
	refused(() => capture(root), "TREE_CHANGED");
	assert.equal(changed, true);
});

test("refuse a new directory member at the final traversal, not silently omit it", t => {
	const { root } = fixture(t);
	write(root, "old-entry");
	const original = fs.opendirSync;
	let scans = 0;
	t.mock.method(fs, "opendirSync", (directory: string, options?: Parameters<typeof fs.opendirSync>[1]) => {
		if (directory === root && ++scans === 2) write(root, "new-member");
		return original(directory, options);
	});
	refused(() => capture(root), "TREE_CHANGED");
	assert.equal(scans, 2);
});

test("CLI emits only the bounded receipt to a pipe and never a redirected regular file", t => {
	const { root, home } = fixture(t);
	write(root, "opaque", Buffer.from([7, 9, 0, 3]));
	const script = fileURLToPath(new URL("../scripts/private-beta-portable-manifest.mjs", import.meta.url));
	const env: NodeJS.ProcessEnv = { NODE_ENV: "test", SystemRoot: process.env.SystemRoot };
	const result = spawnSync(process.execPath, [script, root], { env, encoding: "utf8", timeout: 5000 });
	assert.equal(result.status, 0);
	assert.equal(result.stderr, "");
	assert.equal(result.stdout, JSON.stringify(capture(root)) + "\n");
	const redirected = path.join(home, "stdout.txt");
	const handle = fs.openSync(redirected, "wx");
	try {
		const blocked = spawnSync(process.execPath, [script, root], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", handle, "pipe"] });
		assert.equal(blocked.status, 2);
		assert.equal(blocked.stderr, "Private Beta portable manifest refused: USAGE\n");
	} finally { fs.closeSync(handle); }
	assert.equal(fs.statSync(redirected).size, 0);
	assert.deepEqual(fs.readdirSync(root), ["opaque"]);
});
