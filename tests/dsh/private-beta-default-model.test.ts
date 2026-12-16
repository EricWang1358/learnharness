import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tutorFixture } from "./upstream.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

const runFile = promisify(execFile);
const checkout = fileURLToPath(new URL("../..", import.meta.url));
const runtime = join(checkout, "runtime", "dsh");
const runtimeModule = (name: string) => new URL(`../../runtime/dsh/${name}`, import.meta.url).href;
const appModule = (name: string) => new URL(`../../src/server/${name}`, import.meta.url).href;
const known = { provider: "custom", model: "tutor" };

const nativeSave = `
	import assert from "node:assert/strict";
	import { readFile, writeFile } from "node:fs/promises";
	import { startHost } from ${JSON.stringify(runtimeModule("host.ts"))};
	import { readExplicitDefaultModel } from ${JSON.stringify(runtimeModule("default-model.ts"))};
	import { createOwnedDshModelSelection } from ${JSON.stringify(appModule("dsh-product-model-selection.ts"))};
	const host = await startHost();
	try {
		const read = () => readExplicitDefaultModel(host.ctx);
		const official = host.ctx.get("agentDefaultModel");
		assert.ok(official);
		const stock = official.currentSelection();
		const originalHome = process.env.DSH_HOME;
		delete process.env.DSH_HOME;
		try { assert.throws(read, { message: "DSH profile selection unavailable" }); }
		finally { process.env.DSH_HOME = originalHome; }
		assert.equal(read(), null, "the locked bundle's built-in selection is not a saved user preference");
		const matched = ${JSON.stringify(known)};
		// Fixture-only binding: this fresh temp profile, known static loopback
		// model, and stock editor. It is not a Windows product write lease.
		const owner = Object.freeze({ ctx: host.ctx });
		const patch = host.ctx.get("configEditor").documentPath;
		const beforeHome = await readFile(originalHome + "/cordis.patch.yml", "utf8");
		let currentOwner = owner;
		const choose = createOwnedDshModelSelection({
			currentOwner: () => currentOwner,
			permits: (held, next) => held === owner && next.provider === matched.provider && next.model === matched.model && next.effort === undefined,
			saveNativeDefault: async (held, next, mayCommit) => {
				assert.equal(held, owner);
				assert.ok(mayCommit());
				await official.saveSelection(next);
			},
			readNativeDefault: read,
		});
		try {
			await assert.rejects(choose({ ...matched, model: "not-in-the-fixture" }), { message: "DSH model selection unavailable" });
			assert.equal(read(), null);
			assert.deepEqual(await choose(matched), matched);
		} finally { currentOwner = undefined; }
		await assert.rejects(choose(matched), { message: "DSH model selection unavailable" });
		assert.deepEqual(read(), matched);
		assert.equal(await readFile(originalHome + "/cordis.patch.yml", "utf8"), beforeHome, "no changes to provider or home settings");
		const saved = await readFile(patch, "utf8");
		assert.match(saved, /model: tutor/);
		if (process.env.LH_TEST_MISMATCH === "1") {
			await host.ctx.get("hmr").runExclusive(async () => {
				await writeFile(patch, saved.replace(/model: tutor/, "model: replacement"));
				try {
					assert.deepEqual(official.currentSelection(), matched);
					assert.equal(read(), null, "stale disk/runtime disagreement is not a trusted default");
				} finally { await writeFile(patch, saved); }
			});
			await official.saveSelection({ ...matched, provider: "not-registered" });
			assert.equal(read(), null, "no configured adapter owns the selected route");
			await official.saveSelection(stock);
			assert.equal(read(), null, "restoring inherited stock removes the saved override");
		} else {
			assert.equal(await readFile(patch, "utf8"), saved, "the reader did not rewrite profile bytes");
		}
	} finally { await host.close(); }
`;

async function configure(home: string, destination: string) {
	const patch = await readFile(join(home, "cordis.patch.yml"), "utf8");
	await writeFile(join(destination, "cordis.patch.yml"), patch
		.replace("provider: classroom", `provider: ${known.provider}`)
		.replace("apiKeyEnv: TEST_MODEL_KEY", "apiKeyEnv: OPENCODE_API_KEY"));
}

test("the locked native editor proves an explicit current default but not stock, stale, or unregistered routes", { timeout: 45_000 }, async t => {
	const local = await tutorFixture(t, () => assert.fail("model selection must not dispatch inference"));
	const home = await realpath(local.home);
	await configure(home, home);
	await runFile(process.execPath, ["--input-type=module", "--eval", nativeSave], {
		cwd: home, env: { ...local.env, DSH_HOME: home, LH_TEST_MISMATCH: "1" }, timeout: 35_000, windowsHide: true,
	});
	const beta = startClassroom({ node: process.execPath, cwd: home, entry: join(runtime, "worker.ts"),
		env: { ...local.env, DSH_HOME: home, LH_DSH_PRIVATE_BETA_DEFAULT: "1" } });
	try { assert.equal(await beta.privateBetaDefault(), null, "only the known Beta worker can report known missing proof"); }
	finally { await beta.close(); }
	assert.equal(local.requests.length, 0);
});

test("the owned native default crosses private IPC and runs one ordinary classroom turn with its exact pin", { timeout: 55_000 }, async t => {
	const local = await tutorFixture(t, () => "An ordinary native DSH reply.");
	const parent = await realpath(local.home);
	const data = join(parent, "app-data");
	const home = join(data, "dsh", "home");
	await mkdir(home, { recursive: true, mode: 0o700 });
	await configure(parent, home);
	await runFile(process.execPath, ["--input-type=module", "--eval", nativeSave], {
		cwd: home, env: { ...local.env, DSH_HOME: home }, timeout: 35_000, windowsHide: true,
	});
	assert.equal(local.requests.length, 0);
	const stable = startClassroom({ node: process.execPath, cwd: home, entry: join(runtime, "worker.ts"),
		env: { ...local.env, DSH_HOME: home } });
	try { await assert.rejects(stable.privateBetaDefault(), { message: "DSH profile selection unavailable" }); }
	finally { await stable.close(); }

	const launcher = join(parent, "beta-default-app.mjs");
	await writeFile(launcher, `
		import assert from "node:assert/strict";
		import { existsSync } from "node:fs";
		import { join } from "node:path";
		import { setTimeout as delay } from "node:timers/promises";
		import { readPrivateBetaDshDefault, preparePrivateBetaDshChat, shutdownDshRuntime } from ${JSON.stringify(appModule("dsh-runtime.ts"))};
		import { handleDshChat } from ${JSON.stringify(appModule("dsh-chat.ts"))};
		import { stores } from ${JSON.stringify(appModule("stores.ts"))};
		import { isTurnRunning } from ${JSON.stringify(appModule("turn-liveness.ts"))};
		import { turnFailure } from ${JSON.stringify(appModule("turn-runs.ts"))};
		try {
			assert.ok(process.send && process.connected);
			assert.equal(stores.settingsStore.readSettings()?.models?.strong, undefined);
			const marker = process.env.LH_WINDOWS_PRIVATE_DSH_BETA;
			delete process.env.LH_WINDOWS_PRIVATE_DSH_BETA;
			try { await assert.rejects(readPrivateBetaDshDefault, { message: "DSH profile selection unavailable" }); }
			finally { process.env.LH_WINDOWS_PRIVATE_DSH_BETA = marker; }
			const workspace = join(process.env.LH_DATA_DIR, "dsh", "workspace");
			assert.equal(existsSync(workspace), false);
			await assert.rejects(readPrivateBetaDshDefault("live-only"), { message: "DSH profile selection unavailable" });
			assert.equal(existsSync(workspace), false, "a status read does not boot or provision a cold worker");
			const pin = await readPrivateBetaDshDefault();
			assert.deepEqual(await readPrivateBetaDshDefault("live-only"), pin);
			const directory = process.env.LH_DSH_RUNTIME_DIR;
			const superseded = readPrivateBetaDshDefault();
			delete process.env.LH_DSH_RUNTIME_DIR;
			try { await assert.rejects(superseded, { message: "DSH profile selection unavailable" }); }
			finally { process.env.LH_DSH_RUNTIME_DIR = directory; }
			assert.deepEqual(pin, ${JSON.stringify(known)});
			const record = stores.chatStore.createChat("Native saved model");
			assert.equal(preparePrivateBetaDshChat(record), undefined, "do not prepare an unpinned record");
			stores.chatStore.saveSettings(record.id, { model: { provider: pin.provider, id: pin.model } });
			// A later App setting cannot translate native custom to openrouter or
			// substitute its reasoning control into the already pinned course.
			stores.settingsStore.writeSettings({ version: 1, models: {
				strong: { model: { provider: "not-registered", id: "wrong-app-model" }, thinkingLevel: "max" },
			}, customProvider: { baseUrl: "https://openrouter.ai/api/v1" } });
			const saved = stores.chatStore.getChat(record.id);
			assert.ok(saved && saved.settings?.model);
			const preparing = preparePrivateBetaDshChat(saved);
			assert.ok(preparing);
			const failed = await preparing;
			assert.equal(failed, undefined, failed ? await failed.text() : undefined);
			const input = { type: "text", text: "Continue the ordinary lesson.", requestId: "owned-profile-default-first" };
			const accepted = handleDshChat(saved, input, { snapshot: () => [] });
			assert.equal(accepted?.status, 200);
			for (let attempt = 0; isTurnRunning(record.id) && attempt < 100; ++attempt) await delay(50);
			assert.equal(isTurnRunning(record.id), false);
			assert.equal(turnFailure(record.id), undefined);
			const final = stores.chatStore.getChat(record.id);
			assert.match(JSON.stringify(final.messages), /An ordinary native DSH reply/);
			assert.deepEqual(final.settings.model, { provider: "custom", id: "tutor" });
			assert.equal(final.settings.thinkingLevel, undefined);
			process.send({ ok: true });
		} finally {
			await shutdownDshRuntime();
			process.disconnect();
		}
	`);
	const app = fork(launcher, [], {
		cwd: checkout, execArgv: ["--import", "tsx"],
		env: { ...local.env, NODE_ENV: "production", LH_DESKTOP_SERVER: "1", LH_WINDOWS_PRIVATE_DSH_BETA: "1",
			LH_DATA_DIR: data, LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: process.execPath,
			OPENCODE_API_KEY: "fixture-go" },
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	let errors = "";
	app.stderr?.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-4000); });
	const exit = once(app, "exit");
	t.after(async () => {
		if (app.exitCode === null && app.signalCode === null) app.kill();
		await exit;
	});
	const [receipt] = await Promise.race([
		once(app, "message", { signal: AbortSignal.timeout(25_000) }),
		exit.then(() => assert.fail(`private application stopped before proof: ${errors}`)),
	]);
	assert.deepEqual(receipt, { ok: true });
	assert.deepEqual(await exit, [0, null], errors);
	assert.deepEqual(local.requests.map(request => request.model), [known.model]);
	assert.deepEqual(local.auth, ["go"]);
	assert.match(JSON.stringify(local.requests[0]!.messages), /Continue the ordinary lesson/);
});
