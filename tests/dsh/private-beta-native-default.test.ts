import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxText, type StreamFunction } from "@earendil-works/pi-ai";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import { tutorFixture } from "./upstream.ts";

const childMode = "--native-beta-default-fixture";
const ember = "meta/muse-ember-1.1:free";
const origin = "http://127.0.0.1:47653";
const reply = "The isolated native-default test lesson is complete.";
const absentModel = "beta-tutor-no-longer-configured";
const cases = ["native-effort", "native-no-effort", "stock", "unregistered", "unsupported-effort", "stale-model", "worker-failure"] as const;
type Scenario = typeof cases[number];

if (process.argv[2] === childMode) {
	const scenario = cases.find(candidate => candidate === process.argv[3]);
	assert.ok(scenario);
	await runChild(scenario);
	process.disconnect?.();
} else {
	for (const scenario of cases) test("private beta native default: " + scenario, { timeout: 60_000 }, async t => {
		const { env, home, requests } = await tutorFixture(t, attempt => {
			assert.ok(scenario === "native-effort" || scenario === "native-no-effort", "a refused creation must not contact the fixture model");
			assert.equal(attempt, 1, "one owned session input should issue one model request");
			return reply;
		});
		const profile = join(home, "LearnHarness DSH Beta");
		const data = join(profile, "data");
		const dshHome = join(data, "dsh", "home");
		const runtime = join(home, "resources", "server", "dsh");
		const node = join(runtime, process.platform === "win32" ? "node.exe" : "node");
		for (const dir of [dshHome, runtime]) await mkdir(dir, { recursive: true });
		await writeFile(join(profile, ".learnharness-dsh-private-beta-v1"), "windows-private-dsh-beta-v1\n", { flag: "wx", mode: 0o600 });
		let patch = (await readFile(join(home, "cordis.patch.yml"), "utf-8")).replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY");
		if (scenario === "native-effort") patch = patch
			.replace("provider: classroom", "provider: openrouter")
			.replace("        api: openai-completions\n", "")
			.replace("        models:\n          - id: tutor", "");
		await writeFile(join(dshHome, "cordis.patch.yml"), patch);
		const source = resolve(import.meta.dirname, "../../runtime/dsh");
		for (const file of DSH_RUNTIME_FILES) await copyFile(join(source, file), join(runtime, file));
		if (scenario === "worker-failure") await unlink(join(runtime, "default-model.ts"));
		await symlink(join(source, "node_modules"), join(runtime, "node_modules"), process.platform === "win32" ? "junction" : "dir");
		await copyFile(process.execPath, node);
		const child = fork(import.meta.filename, [childMode, scenario], {
			cwd: home, execArgv: ["--import", new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href],
			env: {
				...env, NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1",
				LH_DESKTOP_API_SECRET: randomBytes(32).toString("hex"), HOSTNAME: "127.0.0.1", PORT: "47653",
				__NEXT_PRIVATE_ORIGIN: origin, LH_DATA_DIR: data, LH_AUTH_FILE: join(profile, "auth.json"),
				LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: node, DSH_HOME: dshHome, OPENROUTER_API_KEY: "fixture-router",
				TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../tsconfig.json"), APPDATA: home, LOCALAPPDATA: home,
			},
			stdio: ["ignore", "ignore", "pipe", "ipc"], signal: t.signal,
		});
		let error = "";
		child.stderr!.on("data", chunk => { error += String(chunk).slice(0, Math.max(0, 8192 - error.length)); });
		let witness: unknown;
		child.on("message", message => { witness = message; });
		const [code] = await once(child, "close");
		assert.equal(code, 0, error);
		assert.deepEqual(witness, { scenario, piCalls: 0 });
		if (scenario === "native-effort" || scenario === "native-no-effort") {
			assert.equal(requests.length, 1);
			assert.equal(requests[0]?.model, scenario === "native-effort" ? ember : "tutor");
			const wireEffort = requests[0]?.reasoning?.effort ?? requests[0]?.reasoning_effort;
			assert.equal(wireEffort, scenario === "native-effort" ? "high" : undefined);
		} else {
			assert.equal(requests.length, 0);
		}
	});
}

async function runChild(scenario: Scenario) {
	assert.equal(process.connected, true);
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	const { privateDshBetaOwnsCourse } = await import("../../src/server/private-dsh-beta.ts");
	const { piModels } = await import("../../src/agent/models.ts");

	if (scenario !== "stock" && scenario !== "worker-failure") {
		// Seed through the installed DSH service, with the same profile and
		// bundled source that the classroom reopens later. Do not pre-fill
		// the app's Strong slot or inject a selection into the app process.
		const { startHost } = await import("../../runtime/dsh/host.ts");
		const native = await startHost();
		try {
			const setter = native.ctx.get("agentDefaultModel");
			assert.ok(setter);
			const nativeRequire = createRequire(new URL("../../runtime/dsh/package.json", import.meta.url));
			const { ReasoningEffortId } = await import(pathToFileURL(nativeRequire.resolve("@deepseek-ai/dsh-llm")).href);
			await setter.saveSelection({
				provider: scenario === "native-effort" ? "openrouter" : scenario === "unregistered" ? "beta-not-registered" : "classroom",
				model: scenario === "native-effort" ? ember : scenario === "stale-model" ? absentModel : "tutor",
				...(scenario === "native-effort" ? { reasoningEffort: ReasoningEffortId("high") } :
					scenario === "unsupported-effort" ? { reasoningEffort: ReasoningEffortId("beta-unsupported") } : {}),
			});
		} finally { await native.close(); }
	}
	const provider = scenario === "native-effort" ? "openrouter" : "classroom";
	const modelId = scenario === "native-effort" ? ember : scenario === "stale-model" ? absentModel : "tutor";
	const dummy = createFauxCore({});
	dummy.setResponses([fauxAssistantMessage([fauxText("Unexpected Pi fallback")])]);
	const model = { ...dummy.getModel(), provider, id: modelId };
	let piCalls = 0;
	const pi: StreamFunction = (route, context, options) => {
		piCalls++;
		return dummy.streamSimple(route, context, options);
	};
	piModels().setProvider(createProvider({
		id: provider, models: [model], auth: { apiKey: { name: "offline sentinel", resolve: async () => ({ auth: {} }) } },
		api: { stream: pi, streamSimple: pi },
	}));
	const actualSecret = process.env.LH_DESKTOP_API_SECRET!;
	const wrongSecret = (actualSecret.startsWith("a") ? "b" : "a") + actualSecret.slice(1);
	const request = (path: string, body?: unknown, secret = actualSecret) => new Request(origin + path, {
		...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
		headers: { host: "127.0.0.1:47653", origin, "sec-fetch-site": "same-origin", "x-learnharness-desktop": secret },
	});
	try {
		assert.equal(settingsStore.readSettings(), null, "a fresh app has no injected Strong model");
		const historical = chatStore.createChat("Existing unrelated local fixture");
		chatStore.saveMessages(historical.id, [{ role: "user", id: "fixture-history", timestamp: 1, content: "Leave existing data unchanged" }]);
		const historicalPath = join(process.env.LH_DATA_DIR!, "chats", historical.id + ".json");
		const historicalBytes = await readFile(historicalPath);
		assert.equal((await create(request("/api/chats", { title: "No access" }, wrongSecret))).status, 403);
		assert.deepEqual(chatStore.listChats().map(chat => chat.id), [historical.id]);
		const created = await create(request("/api/chats", { title: "Use the native default" }));
		if (scenario === "native-effort" || scenario === "native-no-effort") {
			assert.equal(created.status, 200, await created.clone().text());
			const { id } = await created.json() as { id: string };
			const course = chatStore.getChat(id)!;
			assert.equal(privateDshBetaOwnsCourse(course), true);
			const expected = { model: { provider, id: modelId }, ...(scenario === "native-effort" ? { thinkingLevel: "high" } : {}) };
			assert.deepEqual(course.settings, expected);
			assert.equal(settingsStore.readSettings(), null, "native selection must never populate App-wide settings");
			// Add a different App preference *after* birth. A no-effort
			// course must not inherit this unsupported effort on its own model.
			settingsStore.writeSettings({ version: 1, models: { strong: {
				model: { provider: "beta-different-app-preference", id: "not-the-course" }, thinkingLevel: "low",
			} } });
			const run = await send(request("/api/chat", { chatId: id, input: {
				type: "text", text: "Give me a short synthetic example", requestId: "real-native-default",
			} }));
			assert.equal(run.status, 200, await run.clone().text());
			const wire = await stream(request("/api/chats/" + id + "/stream"), { params: Promise.resolve({ id }) });
			assert.equal(wire.status, 200);
			assert.match(await wire.text(), /\[DONE\]/);
			const settled = chatStore.getChat(id)!;
			assert.match(JSON.stringify(settled.messages), /isolated native-default test lesson is complete/);
			assert.deepEqual(settled.settings, expected);
		} else if (scenario === "stale-model") {
			// A persisted selected route can become stale. Do not discover
			// other models while creating a lesson or retry another engine.
			assert.equal(created.status, 200, await created.clone().text());
			const { id } = await created.json() as { id: string };
			const course = chatStore.getChat(id)!;
			assert.deepEqual(course.settings, { model: { provider, id: absentModel } });
			assert.equal(privateDshBetaOwnsCourse(course), true);
			const rejected = await send(request("/api/chat", { chatId: id, input: {
				type: "text", text: "No dispatch for an unavailable pin", requestId: "stale-native-default",
			} }));
			assert.equal(rejected.status, 503);
			assert.deepEqual(chatStore.getChat(id), course, "first send fails closed and leaves the new empty lesson unchanged");
			assert.equal(settingsStore.readSettings(), null);
		} else {
			assert.equal(created.status, 503, await created.clone().text());
			const body = await created.json() as { error: string; code?: string };
			if (scenario === "worker-failure") {
				assert.match(body.error, /classroom is unavailable/i);
				assert.equal(body.code, undefined, "a transport failure is not a Settings prompt");
			} else {
				assert.match(body.error, /native DSH Settings/);
				assert.equal(body.code, scenario === "unsupported-effort" ? undefined : "dsh_native_settings_required");
			}
			assert.deepEqual(chatStore.listChats().map(chat => chat.id), [historical.id], "refusal must not leave an empty lesson");
			assert.equal(settingsStore.readSettings(), null);
		}
		assert.equal(piCalls, 0);
		assert.deepEqual(await readFile(historicalPath), historicalBytes);
		process.send!({ scenario, piCalls });
	} finally {
		piModels().deleteProvider(provider);
		await shutdownDshRuntime();
	}
}
