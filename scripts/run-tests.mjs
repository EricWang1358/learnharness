import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const files = globSync(["tests/*.test.ts", "tests/*.test.tsx", "tests/*.test.cjs"], { cwd: root }).sort();
if (!files.length) throw new Error("No test files found");

const child = spawn(process.execPath, ["--import", "tsx", "--test", ...process.argv.slice(2), ...files], {
	cwd: root,
	env: { ...process.env, NODE_ENV: "test" },
	stdio: "inherit",
	windowsHide: true,
});

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => child.kill(signal));
}
child.once("error", error => {
	console.error("[tests]", error);
	process.exitCode = 1;
});
child.once("exit", (code, signal) => {
	if (signal) {
		console.error(`[tests] terminated by ${signal}`);
		process.exitCode = 1;
	} else {
		process.exitCode = code ?? 1;
	}
});
