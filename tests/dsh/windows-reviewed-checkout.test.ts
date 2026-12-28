import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectReviewedElectronTree } from "../../scripts/build-windows-private-beta.mjs";

test("fresh Git checkouts preserve the reviewed Windows bytes even with core.autocrlf=true", t => {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-reviewed-checkout-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	// Keep the synthetic index, Git settings and checkout entirely independent
	// of the developer's repository (including inherited GIT_DIR and hooks).
	const env: NodeJS.ProcessEnv = {
		NODE_ENV: "test",
		PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
		GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
	};
	const git = (...args: string[]) => execFileSync("git", args, {
		cwd: root, windowsHide: true, env, encoding: "utf8", timeout: 15_000,
	});
	git("init", "--quiet", "--object-format=sha1");
	fs.copyFileSync(new URL("../../.gitattributes", import.meta.url), path.join(root, ".gitattributes"));
	const reviewed = [
		"package-lock.json", "runtime/dsh/package-lock.json", "electron-builder.windows-private-beta.yml",
		"electron/main.cjs", "electron/windows-private-beta.cjs", "electron/windows-private-beta-dsh-entry.cjs",
		"electron/windows-private-beta-product-profile.cjs", "electron/windows-private-beta-classroom-preload.cjs",
		"electron/windows-private-beta-product-document-witness.cjs", "electron/dsh-update-codes.json",
		"electron/right-panel-layout-codec.d.cts",
	];
	const content = "first\nsecond\n";
	const control = "other/package-lock.json";
	for (const name of [...reviewed, control]) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}
	git("-c", "core.autocrlf=false", "add", "--", ".gitattributes", ...reviewed, control);
	const tree = git("write-tree").trim();
	const listing = git("ls-tree", "-r", "-z", tree, "--", "electron");
	for (const mode of ["false", "true"]) {
		const dir = path.join(root, mode);
		git("-c", "core.autocrlf=" + mode, "checkout-index", "--all", "--prefix=" + mode + "/");
		const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
		assert.equal(read(control), mode === "true" ? "first\r\nsecond\r\n" : content);
		for (const name of reviewed) assert.equal(read(name), content, name);
		inspectReviewedElectronTree(dir, listing);
		// A later editor's CRLF conversion still has to fail the raw Git check.
		fs.writeFileSync(path.join(dir, "electron/main.cjs"), "first\r\nsecond\r\n");
		assert.throws(() => inspectReviewedElectronTree(dir, listing), /does not match its reviewed bytes/);
	}
});
