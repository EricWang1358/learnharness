import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const host = "127.0.0.1";
const port = 43093; // Inert input; the fixture does not bind a socket.
const capability = "8c".repeat(32); // Never a real credential.
const refusal = "The private Windows DSH beta server has not been admitted.";

function fixture(t: TestContext, includeNodeOnlyEntry = true) {
	const directory = mkdtempSync(path.join(realpathSync.native(tmpdir()), "lh-beta-instrumentation-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	mkdirSync(path.join(directory, "src/server"), { recursive: true });
	copyFileSync(new URL("../instrumentation.ts", import.meta.url), path.join(directory, "instrumentation.ts"));
	if (includeNodeOnlyEntry) copyFileSync(new URL("../src/server/private-dsh-beta-instrumentation.ts", import.meta.url),
		path.join(directory, "src/server/private-dsh-beta-instrumentation.ts"));
	writeFileSync(path.join(directory, "package.json"), '{"type":"module","private":true}');
	// Sentinel modules exercise the real register() import order without
	// opening a DSH runtime/plugin or contacting a model service or account.
	for (const [module, method] of [
		["dsh-runtime", "attachDshDesktop"], ["remote-model-catalog", "initializeModelCatalog"], ["plugins", "initializePlugins"],
	] as const) {
		writeFileSync(path.join(directory, "src/server", `${module}.ts`), `
			process.send?.({ fixture: ${JSON.stringify(`imported-${module}`)} });
			export function ${method}() { process.send?.({ fixture: ${JSON.stringify(method)} }); }
		`);
	}
	const entry = path.join(directory, "fixture.mjs");
	writeFileSync(entry, `
		import { register } from './instrumentation.ts';
		try { await register(); }
		catch (error) { process.exitCode = 2; console.log(error.message); }
		finally { if (process.connected) process.disconnect(); }
	`);
	return async (changes: Partial<NodeJS.ProcessEnv>) => {
		const child = spawn(process.execPath, [entry], {
			cwd: directory, windowsHide: true,
			env: {
				NEXT_RUNTIME: "nodejs",
				WINDIR: process.env.WINDIR, SystemRoot: process.env.SystemRoot,
				APPDATA: directory, LOCALAPPDATA: directory, HOME: directory, USERPROFILE: directory,
				TMPDIR: directory, TMP: directory, TEMP: directory,
				HOSTNAME: host, PORT: String(port), __NEXT_PRIVATE_ORIGIN: `http://${host}:${port}`,
				LH_DESKTOP_SERVER: "1", LH_DSH_RUNTIME_DIR: path.join(directory, "absent-dsh"), LH_DESKTOP_API_SECRET: capability,
				...changes,
				NODE_ENV: changes.NODE_ENV ?? "production",
			},
			stdio: ["ignore", "pipe", "pipe", "ipc"], timeout: 8_000,
		});
		const packets: unknown[] = [];
		let stdout = "", stderr = "";
		child.on("message", message => packets.push(message));
		child.stdout?.setEncoding("utf8").on("data", chunk => stdout += chunk);
		child.stderr?.setEncoding("utf8").on("data", chunk => stderr += chunk);
		const [status, signal] = await once(child, "close");
		assert.equal(signal, null);
		assert.equal(`${stdout}${stderr}`.includes(capability), false);
		return { status, packets, stdout: stdout.trim(), stderr };
	};
}

test("the real instrumentation entry refuses beta intent before any catalog, plugins or DSH IPC", async t => {
	const run = fixture(t);
	for (const marker of ["1", "", "0", "invalid"]) {
		const result = await run({ NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: marker, LH_TAURI_SERVICE_BRIDGE: "1" });
		assert.deepEqual(result, { status: 2, packets: [], stdout: refusal, stderr: "" });
	}
});

test("without beta intent the existing desktop initialization and Tauri notification remain unchanged", async t => {
	const run = fixture(t);
	const packets = ["imported-dsh-runtime", "attachDshDesktop", "imported-remote-model-catalog", "initializeModelCatalog", "imported-plugins", "initializePlugins"]
		.map(value => ({ fixture: value }));
	const stable = await run({ NODE_ENV: "production" });
	assert.deepEqual(stable, { status: 0, packets, stdout: "", stderr: "" });
	const tauri = await run({ NODE_ENV: "production", LH_TAURI_SERVICE_BRIDGE: "1" });
	assert.deepEqual(tauri, { status: 0, packets: [
		...packets, { channel: "lh:tauri-service", version: 1, op: "ready", host, port },
	], stdout: "", stderr: "" });
});

test("Edge instrumentation never loads the Node-only registration, even with Beta intent", async t => {
	const run = fixture(t, false);
	assert.deepEqual(await run({ NODE_ENV: "production", NEXT_RUNTIME: "edge", LH_WINDOWS_PRIVATE_DSH_BETA: "1" }), {
		status: 0, packets: [], stdout: "", stderr: "",
	});
});
