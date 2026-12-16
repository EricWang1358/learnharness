import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DSH_RUNTIME_FILES, DSH_WINDOWS_PRODUCT_FILES } from "../../../scripts/dsh-runtime-files.mjs";
import { DSH_JSONL_WRITER_DIRECTORY, inspectStagedDshJsonlWriter, stageDshJsonlWriter } from "../../../scripts/dsh-jsonl-writer-stage.mjs";
import { isolatedProfile } from "./profile.mjs";

const project = resolve(import.meta.dirname, "../../..");
export const nativeFixture = process.platform === "win32" && process.arch === "x64" &&
	!!process.env.LH_TEST_WINDOWS_CC && !!process.env.LH_TEST_NODE_SDK;

/** Test TU only. The product build accepts no override for this source. */
export function compileIsolated(directory) {
	const compiler = process.env.LH_TEST_WINDOWS_CC;
	const sdk = process.env.LH_TEST_NODE_SDK;
	if (!nativeFixture || !compiler || !sdk) throw new Error("An x64 Windows compiler and Node SDK are required");
	const inputs = [join(import.meta.dirname, "isolated-owner.c"), join(sdk, "x64", "node.lib")];
	const include = join(sdk, "include", "node");
	const libs = ["shell32", "ole32", "uuid", "advapi32", "bcrypt"];
	const defines = ["LH_BUILD_WIN64_PRODUCT_NOTE_CARRIER", "_WIN32_WINNT=0x0A00", "WINVER=0x0A00"];
	const output = join(directory, "lesson-owner.node");
	const args = basename(compiler).toLowerCase() === "cl.exe" ? [
		"/nologo", "/std:c17", "/W4", "/WX", "/O2", "/MT", "/LD", "/utf-8",
		...defines.map(d => "/D" + d), "/I" + include, ...inputs, ...libs.map(l => l + ".lib"), "/link", "/OUT:" + output,
	] : [
		"-std=c17", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-D_M_X64=100", "-DNTDDI_VERSION=0x0A00000C",
		...defines.map(d => "-D" + d), "-I" + include, ...inputs, ...libs.map(l => "-l" + l), "-o", output,
	];
	execFileSync(compiler, args, { cwd: directory, windowsHide: true, timeout: 120_000, stdio: "inherit" });
	return output;
}

// Recreate the locked build layout in a new scratch tree. Resolve dependencies
// against one SDK instance and copy the hash-checked JSONL package verbatim.
export async function stageIsolatedWorker(t, env, serverCopy = "") {
	const source = serverCopy ? join(await realpath(serverCopy), "dsh") : join(project, "runtime", "dsh");
	const profile = await isolatedProfile(t, { initialized: false });
	const app = join(profile.parent, "app");
	const runtime = join(app, "dist", ".lh-private-beta-qa-On1a8Q", "win-unpacked", "resources", "server", "dsh");
	const modules = join(runtime, "node_modules");
	await mkdir(join(modules, "@deepseek-ai"), { recursive: true });
	for (const folder of ["", "@deepseek-ai"]) {
		const installed = join(source, "node_modules", folder);
		for (const item of await readdir(installed, { withFileTypes: true })) {
			if (item.name.startsWith(".") || item.name === "@deepseek-ai" || !item.isDirectory()) continue;
			const target = join(modules, folder, item.name);
			const original = await realpath(join(installed, item.name));
			if (item.name === "dsh-session-persistence-jsonl") await cp(original, target, { recursive: true, errorOnExist: true, force: false });
			else await symlink(original, target, "junction");
		}
	}
	const gitBytes = name => execFileSync("git", ["show", "HEAD:" + name], { cwd: project, windowsHide: true });
	for (const name of [...DSH_RUNTIME_FILES, ...DSH_WINDOWS_PRODUCT_FILES]) {
		if (serverCopy && !(await readFile(join(source, name))).equals(gitBytes("runtime/dsh/" + name))) {
			throw new Error("Server copy does not match checked-out DSH sources");
		}
		if (name !== "package-lock.json") await copyFile(join(source, name), join(runtime, name));
	}
	// Git's exact LF lock bytes even in an autocrlf worktree.
	for (const [root, name] of [[app, "package-lock.json"], [runtime, "runtime/dsh/package-lock.json"]]) {
		await writeFile(join(root, "package-lock.json"), gitBytes(name), { flag: "wx" });
	}
	if (serverCopy) {
		// Copy the staged writer too. Never load the desktop executable or its
		// production owner in this Chromium test. All launchers are local fixtures.
		await cp(join(source, DSH_JSONL_WRITER_DIRECTORY), join(runtime, DSH_JSONL_WRITER_DIRECTORY),
			{ recursive: true, errorOnExist: true, force: false });
		inspectStagedDshJsonlWriter(runtime);
	} else stageDshJsonlWriter(app, runtime);
	compileIsolated(runtime);
	if (env.DSH_HOME) await copyFile(join(env.DSH_HOME, "cordis.patch.yml"), join(profile.home, "cordis.patch.yml"));
	return {
		...profile, entry: join(runtime, "worker.ts"),
		env: { ...env, DSH_HOME: profile.home, HOME: profile.parent, USERPROFILE: profile.parent,
			NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_PROFILE: "product-v1",
			LH_DSH_PRIVATE_BETA_DEFAULT: "1", LH_DSH_PRIVATE_BETA_COURSE_TOOLS: "1" },
	};
}
