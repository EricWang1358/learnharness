import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import semver from "semver";
import { bundledDsh } from "../electron/dsh-runtime.cjs";
import { DSH_RUNTIME_FILES } from "./dsh-runtime-files.mjs";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "runtime", "dsh");
const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
if (!semver.satisfies(process.version, manifest.engines.node)) {
	throw new Error(`DSH requires Node ${manifest.engines.node}, got ${process.version}`);
}
if (!process.env.npm_execpath) throw new Error("Run npm run desktop:dsh");

// Official Node archives place LICENSE beside node.exe or one level above bin/node.
const bin = dirname(process.execPath);
const license = [join(bin, "LICENSE"), resolve(bin, "../LICENSE")].find(file =>
	existsSync(file) && readFileSync(file, "utf8").includes("Copyright Node.js contributors"));
if (!license) throw new Error("Use a Node distribution with its LICENSE file");

const staging = join(root, ".next", "dsh-staging");
const target = bundledDsh(join(root, ".next")).LH_DSH_RUNTIME_DIR;
const { LH_DSH_RUNTIME_DIR: directory, LH_DSH_NODE: node } = bundledDsh(staging);
rmSync(staging, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });
try {
	// Install from the lock in an empty tree. Never copy a developer's runtime home or modules.
	for (const name of DSH_RUNTIME_FILES) {
		copyFileSync(join(source, name), join(directory, name));
	}
	execFileSync(process.execPath, [
		process.env.npm_execpath, "ci", "--omit=dev", "--no-audit", "--no-fund", "--no-bin-links",
	], { cwd: directory, stdio: "inherit" });
	copyFileSync(process.execPath, node);
	copyFileSync(license, join(directory, "LICENSE-node"));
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
