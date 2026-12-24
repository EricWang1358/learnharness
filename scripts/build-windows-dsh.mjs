import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32" || process.arch !== "x64" || !process.env.npm_execpath) {
	throw new Error("Use npm run desktop:dsh:windows on Windows x64.");
}
const cwd = resolve(import.meta.dirname, "..");
const main = process.argv.includes("--main");
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
if (main && git("branch", "--show-current") !== "main") throw new Error("Local DSH Main requires branch main");
const buildId = main ? git("rev-parse", "--short=10", "HEAD") + "-" + new Date().toISOString().replace(/[-:.]/g, "") : "";
const options = {
	cwd,
	env: { ...process.env, LH_BUILD_DSH_WINDOWS: "1", NEXT_TELEMETRY_DISABLED: "1", LH_DSH_MAIN_BUILD: buildId },
	stdio: "inherit",
};
const run = (...args) => execFileSync(process.execPath, args, options);
// build-server generates and validates the complete authoring kit directly
// in standalone. Don't emit a second copy for the development web server.
run(process.env.npm_execpath, "run", "plugins:build-core");
run(fileURLToPath(import.meta.resolve("next/dist/bin/next")), "build");
run("scripts/build-server.mjs");
run(process.env.npm_execpath, "run", "desktop:dsh");
run("scripts/package-windows-dsh.mjs", ...(main ? ["--main"] : []));
