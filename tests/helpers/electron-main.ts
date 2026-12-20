import { readFileSync } from "node:fs";
import Module from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const filename = fileURLToPath(new URL("../../electron/main.cjs", import.meta.url));
const source = readFileSync(filename, "utf8");

// vm.Script parses a plain script. Use the same function boundary as Node so
// the product and QA dispatchers can return before stable startup. Only the
// stable path exposes these bindings to subsequent assertions in the same VM.
const entry = Module.wrap(source + `
Object.assign(globalThis, {
	main, startServer, createWindow, normalizeAppearance, log,
	setupAutoUpdater, checkForUpdates, reportUpdateStatus, installUpdateNow,
});
Object.defineProperties(globalThis, {
	appearance: { get: () => appearance, set: value => { appearance = value; } },
	serverProcess: { get: () => serverProcess, set: value => { serverProcess = value; } },
	updateState: { get: () => updateState },
});
`);

export const mainSource = `{
	const mod = { exports: {} };
	const invoke = ${entry}
	invoke.call(mod.exports, mod.exports, require, mod, ${JSON.stringify(filename)}, ${JSON.stringify(dirname(filename))});
}`;
