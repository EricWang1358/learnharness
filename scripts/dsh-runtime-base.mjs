/**
 * DSH harness runtime base cache + hardlink assembly.
 *
 * The heavy, rarely-changing part of runtime/dsh (node_modules from
 * package-lock.json + node.exe) is content-keyed and stored immutably in a
 * shared cache. runtime/*.ts source files are never part of the cache — they
 * are copied fresh on every build so editing worker.ts is instant.
 *
 * Assembly uses NTFS hardlinks (same volume) with automatic copy fallback
 * (cross-volume / non-NTFS). Cached files are read-only so a later in-place
 * write can never mutate the shared cache through a link.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";

export function dshBaseCacheRoot(root, env = process.env) {
	return env.LH_DSH_BASE_CACHE ? resolve(env.LH_DSH_BASE_CACHE) : join(root, "node_modules", ".cache", "lh-dsh-base");
}

export function dshBaseCacheKey(root) {
	const hash = createHash("sha256");
	hash.update(`${process.version}\0${process.platform}\0${process.arch}\0`);
	for (const name of ["package-lock.json", "package.json", ".npmrc"]) {
		const file = join(root, "runtime", "dsh", name);
		hash.update(name).update("\0");
		if (fs.existsSync(file)) hash.update(fs.readFileSync(file));
		hash.update("\0");
	}
	return hash.digest("hex");
}

/** A Windows build may share the dependency directory until the final
 * packaging pass. Never trust a junction supplied by a prebuilt stage. */
export function verifiedDshModules(root, env = process.env) {
	const key = dshBaseCacheKey(root);
	const base = join(dshBaseCacheRoot(root, env), key);
	const marker = join(base, ".complete");
	const modules = join(base, "node_modules");
	if (fs.realpathSync.native(base) !== base || !fs.lstatSync(marker).isFile() ||
		fs.readFileSync(marker, "utf8") !== key || !fs.lstatSync(modules).isDirectory() ||
		fs.realpathSync.native(modules) !== modules) throw new Error("Invalid DSH dependency cache");
	return modules;
}

export function linkOrCopyFile(source, target) {
	try {
		fs.linkSync(source, target);
		return "link";
	} catch {
		fs.copyFileSync(source, target);
		return "copy";
	}
}

/** Hardlink a tree (directories are real directories; files are hardlinks with copy fallback). */
export function linkOrCopyTree(source, target, filter = () => true) {
	if (!filter(source)) return { linked: 0, copied: 0 };
	fs.mkdirSync(target, { recursive: true });
	let linked = 0;
	let copied = 0;
	const walk = (from, to) => {
		for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
			const src = join(from, entry.name);
			const dst = join(to, entry.name);
			if (!filter(src)) continue;
			if (entry.isDirectory()) {
				fs.mkdirSync(dst, { recursive: true });
				walk(src, dst);
			} else if (entry.isFile()) {
				if (linkOrCopyFile(src, dst) === "link") linked++;
				else copied++;
			}
		}
	};
	walk(source, target);
	return { linked, copied };
}

function markReadOnly(directory) {
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const full = join(directory, entry.name);
		if (entry.isDirectory()) markReadOnly(full);
		else if (entry.isFile()) fs.chmodSync(full, 0o444);
	}
}

/** Ensure and return the immutable base dir (node_modules + node.exe + LICENSE-node). */
export function ensureDshBase(root, options = {}) {
	const log = options.log ?? console.log;
	const runInstall = options.install ?? ((tmp) => execFileSync(process.execPath, [
		process.env.npm_execpath, "ci", "--omit=dev", "--no-audit", "--no-fund", "--no-bin-links",
	], { cwd: tmp, stdio: "inherit" }));
	const cacheRoot = dshBaseCacheRoot(root, options.env ?? process.env);
	const key = dshBaseCacheKey(root);
	const cacheDir = join(cacheRoot, key);
	const complete = join(cacheDir, ".complete");
	if (fs.existsSync(complete)) {
		log(`[dsh-base] cache hit ${key.slice(0, 12)} (${cacheDir})`);
		return cacheDir;
	}
	fs.mkdirSync(cacheRoot, { recursive: true });
	const tmp = join(cacheRoot, `.tmp-${key.slice(0, 16)}-${process.pid}`);
	fs.rmSync(tmp, { recursive: true, force: true });
	fs.mkdirSync(tmp, { recursive: true });
	try {
		for (const name of ["package.json", "package-lock.json"]) {
			fs.copyFileSync(join(root, "runtime", "dsh", name), join(tmp, name));
		}
		const npmrc = join(root, "runtime", "dsh", ".npmrc");
		if (fs.existsSync(npmrc)) fs.copyFileSync(npmrc, join(tmp, ".npmrc"));
		runInstall(tmp);
		const bin = dirname(process.execPath);
		const license = [join(bin, "LICENSE"), resolve(bin, "../LICENSE")].find((file) =>
			fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("Copyright Node.js contributors"));
		if (!license) throw new Error("Use a Node distribution with its LICENSE file");
		fs.copyFileSync(process.execPath, join(tmp, "node.exe"));
		fs.copyFileSync(license, join(tmp, "LICENSE-node"));
		// Remove the .npmrc copy from the published base (it stays on .next runtime only via DSH_RUNTIME_FILES).
		fs.rmSync(join(tmp, ".npmrc"), { force: true });
		markReadOnly(tmp);
		fs.chmodSync(tmp, 0o755);
		fs.writeFileSync(join(tmp, ".complete"), key, "utf8");
		try {
			fs.renameSync(tmp, cacheDir);
		} catch (error) {
			// Another concurrent worktree published the identical base first.
			if (!fs.existsSync(join(cacheDir, ".complete"))) throw error;
			log(`[dsh-base] concurrent cache fill won by another process, reusing ${key.slice(0, 12)}`);
		}
		log(`[dsh-base] base cache ready ${key.slice(0, 12)}`);
		return cacheDir;
	} catch (error) {
		fs.rmSync(tmp, { recursive: true, force: true });
		throw error;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}
