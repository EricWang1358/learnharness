import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const source = resolve(import.meta.dirname, "../native/windows-private-beta-note");
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const regular = file => {
	if (!isAbsolute(file) || !lstatSync(file).isFile() || realpathSync.native(file) !== file) {
		throw new Error("Missing or redirected native build input");
	}
	return file;
};

/** Compile the product sources only. Node-API v8 is ABI-stable. Pass the
 * absolute toolchain executable and an x64 Node SDK (include/node, x64).
 * No install, remote download, extra flags, source or binary override. */
export function buildWindowsLessonOwner(runtime, { compiler, nodeSdk } = {}) {
	if (process.platform !== "win32" || process.arch !== "x64" || !compiler || !nodeSdk) {
		throw new Error("Windows x64 native compiler and Node SDK are required");
	}
	regular(compiler);
	const cc = basename(compiler).toLowerCase();
	if (cc !== "cl.exe" && cc !== "clang.exe") throw new Error("Use MSVC or LLVM-MinGW for Windows x64");
	const include = join(nodeSdk, "include", "node");
	const lib = regular(join(nodeSdk, "x64", "node.lib"));
	regular(join(include, "node_api.h"));
	const inputs = ["product-owner.c", "desktop-family.c"].map(file => regular(join(source, file)));
	const libs = ["shell32", "ole32", "uuid", "advapi32", "bcrypt"];
	const defines = ["LH_BUILD_WIN64_PRODUCT_NOTE_CARRIER", "_WIN32_WINNT=0x0A00", "WINVER=0x0A00"];
	const staging = mkdtempSync(join(tmpdir(), "lh-product-native-"));
	const name = "lesson-owner.node";
	try {
		const args = cc === "cl.exe" ? [
			"/nologo", "/std:c17", "/W4", "/WX", "/O2", "/MT", "/LD", "/utf-8",
			...defines.map(d => "/D" + d), "/I" + include, ...inputs, lib,
			...libs.map(l => l + ".lib"), "/link", "/OUT:" + name, "/Brepro",
		] : [
			"-std=c17", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-D_M_X64=100",
			"-DNTDDI_VERSION=0x0A00000C", ...defines.map(d => "-D" + d),
			"-I" + include, ...inputs, lib, ...libs.map(l => "-l" + l), "-Wl,--no-insert-timestamp", "-o", name,
		];
		execFileSync(compiler, args, { cwd: staging, windowsHide: true, timeout: 120_000, stdio: "inherit" });
		const built = regular(join(staging, name));
		const sha256 = hash(built);
		copyFileSync(built, join(runtime, name), constants.COPYFILE_EXCL);
		return { sha256, compiler: cc, compilerSha256: hash(compiler), nodeLibSha256: hash(lib) };
	} finally { rmSync(staging, { force: true, recursive: true }); }
}
