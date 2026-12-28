import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFile, copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { plan } from "../../dsh/tree-lesson.ts";
import { tutorFixture } from "../../dsh/upstream.ts";
import { stageIsolatedWorker } from "./worker.mjs";

export const channel = "lh:windows-private-beta-service";
export const host = "127.0.0.1";

/** This is an application test, never a launcher for the desktop executable.
 * Put an isolated NTFS-backed worker under a disposable server tree. */
export async function prepareIsolatedApp(t: TestContext, serverCopy?: string, transferPassage?: string) {
	const { env, requests, trackChild } = await tutorFixture(t, count => {
		const step = plan[count - 1];
		assert.ok(step !== undefined, "unexpected model call");
		if (transferPassage && typeof step === "object" && step.calls?.some(call => call.name === "quiz")) {
			return { ...step, text: transferPassage };
		}
		return step;
	});
	const profile = await stageIsolatedWorker(t, env, serverCopy);
	const runtime = dirname(profile.entry);
	const standalone = join(dirname(runtime), "standalone");
	const node = join(runtime, "node.exe");
	await mkdir(standalone);
	await copyFile(process.execPath, node);
	await writeFile(join(profile.home, ".env"), "TEST_MODEL_KEY=local-fixture\n", { flag: "wx" });
	await appendFile(join(profile.home, "cordis.patch.yml"),
		"        retryPolicy:\n          mode: normal\n          maxRetries: 1\n" +
		"          backoff: { initialDelayMs: 500, maxDelayMs: 500, jitterRatio: 0 }\n" +
		"- id: session-log-deepseek\n  disabled: true\n- id: session-telemetry-otel\n  disabled: true\n");
	const secret = randomBytes(32).toString("hex");
	const serverEnv: NodeJS.ProcessEnv = {
		// Use the product's small environment. Keep only the test TEMP root
		// for the isolated Known Folder selector in the separate native TU.
		NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_PROFILE: "product-v1",
		NEXT_TELEMETRY_DISABLED: "1", DSH_TELEMETRY_DISABLED: "1",
		HOME: profile.root, USERPROFILE: profile.root, APPDATA: profile.root, LOCALAPPDATA: profile.root,
		SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
		TEMP: env.TEMP, TMP: env.TMP, TMPDIR: env.TEMP,
		LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: secret, HOSTNAME: host,
		LH_DATA_DIR: join(profile.root, "data"), LH_AUTH_FILE: join(profile.root, "auth.json"),
		LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: node,
	};
	const launch = (port?: number, mode?: string) => {
		const entry = join(standalone, "server.js");
		const child = fork(entry, mode ? [mode] : [], {
			execPath: node, cwd: standalone, signal: t.signal,
			execArgv: mode ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : [],
			env: { ...serverEnv, ...(port && { PORT: String(port) }),
				...(mode && { TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../../tsconfig.json") }) },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		trackChild(child);
		const ended = once(child, "exit");
		const nonce = randomBytes(32).toString("hex");
		const ready = Promise.withResolvers<void>();
		child.on("message", (message: { channel?: string; op?: string; port?: number; fixture?: string; nonce?: string }) => {
			if (message.fixture === "listener") port = message.port;
			if (message.channel !== channel) return;
			if (message.op === "hello" && port) child.send({ channel, version: 1, op: "start", nonce, host, port });
			if (message.op === "owned-ready" && message.nonce === nonce && message.port === port) ready.resolve();
		});
		return { child, ended, ready: ready.promise };
	};
	return { profile, runtime, standalone, requests, secret, launch };
}
