import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { after } from "node:test";

/** Keep host tests on the fixture even when a real CLI is on PATH. */
export function installFixtureCli(bin: string, script: string) {
	const prior = process.env.PATH;
	process.env.PATH = bin + delimiter + (prior ?? "");
	after(() => {
		if (prior === undefined) delete process.env.PATH;
		else process.env.PATH = prior;
	});
	if (process.platform !== "win32") {
		writeFileSync(join(bin, "agy"), '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + ' "$@"\n', { mode: 0o700 });
		return;
	}
	// Windows cannot execute a shebang. Redirect only the discovered test marker
	// to Node, preserving the real subprocess, IPC, working directory and options.
	const marker = join(bin, "agy.exe");
	writeFileSync(marker, "");
	const { spawn, execFile } = childProcess;
	const redirect: ProxyHandler<typeof spawn | typeof execFile> = {
		apply(target, receiver, args) {
			if (args[0] === marker) {
				args[0] = process.execPath;
				args[1] = [script, ...args[1]];
			}
			return Reflect.apply(target, receiver, args);
		},
	};
	childProcess.spawn = new Proxy<typeof spawn>(spawn, redirect);
	childProcess.execFile = new Proxy<typeof execFile>(execFile, redirect);
	syncBuiltinESMExports();
	after(() => {
		Object.assign(childProcess, { spawn, execFile });
		syncBuiltinESMExports();
	});
}
