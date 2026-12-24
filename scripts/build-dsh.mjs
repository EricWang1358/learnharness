import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import semver from "semver";
import { bundledDsh } from "../electron/dsh-runtime.cjs";
import { DSH_RUNTIME_FILES } from "./dsh-runtime-files.mjs";
import { ensureDshBase, linkOrCopyTree, verifiedDshModules } from "./dsh-runtime-base.mjs";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "runtime", "dsh");
const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
if (!semver.satisfies(process.version, manifest.engines.node)) {
	throw new Error(`DSH requires Node ${manifest.engines.node}, got ${process.version}`);
}
if (!process.env.npm_execpath) throw new Error("Run npm run desktop:dsh");

// The base (node_modules + node.exe) is cached by lockfile hash; runtime/*.ts
// sources are always fresh from runtime/dsh. Base files are hardlinked
// read-only from the cache, then sources copied over them.
const staging = join(root, ".next", "dsh-staging");
const target = bundledDsh(join(root, ".next")).LH_DSH_RUNTIME_DIR;
const { LH_DSH_RUNTIME_DIR: directory } = bundledDsh(staging);
rmSync(staging, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });
try {
	const base = ensureDshBase(root);
	// Avoid creating tens of thousands of short-lived NTFS links before
	// the packager filters, verifies and materializes the real tree.
	const modules = join(directory, "node_modules");
	if (process.platform === "win32" && process.env.LH_BUILD_DSH_WINDOWS === "1") {
		const verified = verifiedDshModules(root);
		try { symlinkSync(verified, modules, "junction"); }
		catch { linkOrCopyTree(verified, modules); }
	} else linkOrCopyTree(join(base, "node_modules"), modules);
	for (const file of ["node.exe", "LICENSE-node"]) {
		try { linkSync(join(base, file), join(directory, file)); }
		catch { copyFileSync(join(base, file), join(directory, file)); }
	}
	for (const name of DSH_RUNTIME_FILES) {
		copyFileSync(join(source, name), join(directory, name));
	}
	// Only the two portable, inert downloads belong in the classroom.
	// Do not include our build tree, example decks or any learner files.
	const standalone = join(root, ".next", "standalone");
	if (existsSync(join(standalone, "server.js"))) {
		const kit = join(staging, "phone");
		execFileSync(process.execPath, [join(root, "scripts", "package-learnh-phone.mjs"), kit, "--desktop"],
			{ cwd: root, stdio: "inherit" });
		const assets = join(standalone, "public", "learnh-phone");
		mkdirSync(assets, { recursive: true });
		for (const file of ["plugin.json", "editor.json", "player.json"]) copyFileSync(join(kit, file), join(assets, file));
	}
	rmSync(target, { recursive: true, force: true });
	renameSync(directory, target);
	console.log(`[build-dsh] ${process.platform}-${process.arch} with Node ${process.version} ready`);
} finally {
	rmSync(staging, { recursive: true, force: true });
}
