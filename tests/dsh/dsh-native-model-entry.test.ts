import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { ModelSlot, ModelsSettings } from "../../src/core/settings.ts";
import { tutorFixture } from "./upstream.ts";

const models = {
	strong: { model: { provider: "openrouter", id: "meta/muse-ember-1.1:free" }, thinkingLevel: "max" },
	cheap: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" }, thinkingLevel: "high" },
	vision: { model: { provider: "opencode-go", id: "deepseek-v4.1-flash" }, thinkingLevel: "low" },
} satisfies Record<keyof ModelsSettings, ModelSlot>;

const reply = (attempt: number) => `Formal classroom synthetic reply ${attempt}.`;
const desktopSecret = "1".repeat(64);

test("a formal classroom uses the exact DSH profile and account, with no second sign-in or model fallback", { timeout: 65_000 }, async t => {
	const inherited = process.env;
	let shutdown: (() => Promise<void>) | undefined;
	let assertNoEgress: (() => Promise<void>) | undefined;
	const { auth, endpoint, home, requests } = await tutorFixture(t, reply, async () => {
		await shutdown?.();
		await assertNoEgress?.();
	});
	const data = join(home, "app");
	const dshHome = join(data, "dsh", "home");
	const profile = join(dshHome, "profiles", "web");
	const temporaryRuntime = join(home, "worker-with-loopback-fence");
	const credentials = join(dshHome, ".credentials.yaml");
	const legacyAuth = join(home, "auth.json");
	const blocked = join(home, "blocked-egress");
	assertNoEgress = () => assert.rejects(access(blocked), { code: "ENOENT" }, "no process attempted non-fixture TCP");
	await mkdir(profile, { recursive: true });
	await mkdir(temporaryRuntime, { recursive: true });
	await writeFile(legacyAuth, "{}", { mode: 0o600 });

	// The installed DSH web composition accepts both the provider dictionary
	// from Models settings and an explicit provider row. The IDs below are
	// from the pinned catalog. Only the endpoint and test credential differ.
	const profilePatch = [
		"- id: llm-pi-ai", "  config:", "    providers:", "      openrouter:",
		`        baseURL: ${endpoint}`,
		"        retryPolicy: { mode: normal, maxRetries: 0 }",
		"        models:", `          - id: ${models.strong.model.id}`, `          - id: ${models.cheap.model.id}`,
		"",
	].join("\n");
	const noTitle = "- id: session-title-llm\n  disabled: true\n";
	const withVision = noTitle + [
		"- insert:", "    - id: llm-pi-ai-opencode-go", "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
		"      config:", "        provider: opencode-go", "        apiKeyEnv: LH_FIXTURE_NATIVE_GO",
		`        baseURL: ${endpoint}`,
		"        retryPolicy: { mode: normal, maxRetries: 0 }",
		"        models:", `          - id: ${models.vision.model.id}`, "",
	].join("\n");
	const account = "version: 1\nrecords:\n  llm-pi-ai/openrouter:\n    kind: api-key\n    key: fixture-router\n";
	const bothAccounts = account + "refs:\n  LH_FIXTURE_NATIVE_GO: fixture-go\n";
	const homePatch = join(dshHome, "cordis.patch.yml");
	await writeFile(join(profile, "cordis.patch.yml"), profilePatch);
	await writeFile(homePatch, withVision);
	await writeFile(credentials, bothAccounts, { mode: 0o600 });

	// No authenticated remote clients or production substitutes. The same
	// loopback socket fence surrounds the app routes and runs before the
	// real installed worker module in its own test child. Only the fake
	// provider's exact port is an accepted outgoing TCP destination.
	const fence = join(temporaryRuntime, "loopback.mjs");
	await writeFile(fence, [
		'import { Socket } from "node:net";',
		'import { appendFileSync } from "node:fs";',
		"const connect = Socket.prototype.connect;",
		"const guarded = function (...args) {",
		"  const first = Array.isArray(args[0]) ? args[0][0] : args[0];",
		'  const host = typeof first === "object" ? first?.host : args[1];',
		'  const port = typeof first === "object" ? first?.port : first;',
		`  if (host !== "127.0.0.1" || Number(port) !== ${Number(new URL(endpoint).port)}) {`,
		`    appendFileSync(${JSON.stringify(blocked)}, "blocked\\n");`,
		'    throw new Error("Fixture blocks non-provider TCP destinations");',
		"  }",
		"  return connect.apply(this, args);",
		"};",
		"Socket.prototype.connect = guarded;",
		"export function restore() { if (Socket.prototype.connect === guarded) Socket.prototype.connect = connect; }",
		"",
	].join("\n"));
	await writeFile(join(temporaryRuntime, "worker.ts"), [
		'import "./loopback.mjs";',
		`await import(${JSON.stringify(new URL("../../runtime/dsh/worker.ts", import.meta.url).href)});`,
		"",
	].join("\n"));
	const { restore } = await import(pathToFileURL(fence).href) as { restore(): void };
	process.env = {
		PATH: inherited.PATH, SystemRoot: inherited.SystemRoot, TEMP: home, TMP: home, TMPDIR: home,
		HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, NODE_ENV: "test",
		LH_DATA_DIR: data, LH_AUTH_FILE: legacyAuth, LH_IGNORE_ENV_KEYS: "1",
		LH_TAURI_SERVICE_BRIDGE: "1", LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: desktopSecret,
		LH_DSH_NODE: process.execPath, LH_DSH_RUNTIME_DIR: temporaryRuntime, DSH_TELEMETRY_DISABLED: "1",
	};
	t.after(() => { process.env = inherited; restore(); });

	const { shutdownDshRuntime, dshPickerModels } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: getCourse } = await import("../../app/api/chats/[id]/route.ts");
	const { PUT: updateCourse } = await import("../../app/api/chats/[id]/settings/route.ts");
	const { PUT: updateSection } = await import("../../app/api/settings/[section]/route.ts");
	const { parseModelsRefusal } = await import("../../components/chat.tsx");
	const { stores } = await import("../../src/server/stores.ts");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { createFauxCore, createProvider } = await import("@earendil-works/pi-ai");
	const { piModels } = await import("../../src/agent/models.ts");

	let legacyCalls = 0;
	const neverPi = () => { legacyCalls++; throw new Error("The LearnHarness Pi fallback must not run"); };
	for (const provider of new Set(Object.values(models).map(slot => slot.model.provider))) {
		const pins = Object.values(models).filter(slot => slot.model.provider === provider);
		piModels().setProvider(createProvider({
			id: provider, models: pins.map(pin => ({ ...createFauxCore({}).getModel(), ...pin.model })),
			auth: { apiKey: { name: "Offline defense fixture", resolve: async () => ({ auth: {} }) } },
			api: { stream: neverPi, streamSimple: neverPi },
		}));
	}
	t.after(() => {
		for (const provider of new Set(Object.values(models).map(slot => slot.model.provider))) piModels().deleteProvider(provider);
	});

	const request = (path: string, method = "GET", body?: unknown) => new Request("http://127.0.0.1" + path, {
		method, headers: { "content-type": "application/json", "x-learnharness-desktop": desktopSecret },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const section = (name: string, body: unknown) => updateSection(
		request(`/api/settings/${name}`, "PUT", body), { params: Promise.resolve({ section: name }) },
	);
	const courseParams = (id: string) => ({ params: Promise.resolve({ id }) });
	const course = async () => {
		const created = await create(request("/api/chats", "POST", { title: "Seminar on counting empty groups" }));
		assert.equal(created.status, 200, await created.clone().text());
		const { id } = await created.json() as { id: string };
		assert.notEqual(stores.chatStore.getChat(id)?.kind, "practice");
		return id;
	};
	const input = (id: string, label: string) => send(request("/api/chat", "POST", {
		chatId: id,
		input: { type: "text", text: `Seminar participant: ${label}.`, requestId: label },
	}));
	const events = async (id: string) => {
		const result = await stream(request(`/api/chats/${id}/stream`), courseParams(id));
		const body = await result.text();
		assert.equal(result.status, 200, body);
		return body;
	};
	const bytes = (id: string) => readFile(join(data, "chats", id + ".json"));

	assert.equal((await section("graph", { enabled: false })).status, 200);
	const routes = await dshPickerModels();
	// DSH web boot can provision local browser-session grants in this same
	// disposable store. These are not new provider logins. Fingerprint only
	// after boot, never put the grants themselves in test output.
	const credentialFingerprint = async () => createHash("sha256").update(await readFile(credentials)).digest("hex");
	const bootFingerprint = await credentialFingerprint();
	for (const { model, thinkingLevel } of Object.values(models)) {
		assert.ok(routes.some(route => route.provider === model.provider && route.id === model.id && route.supportedLevels.includes(thinkingLevel)));
	}
	assert.ok(routes.some(route => route.provider === models.vision.model.provider && route.id === models.vision.model.id && route.input.includes("image")));

	await t.test("missing Strong takes the existing setup response even when Cheap and Vision are available", async () => {
		assert.equal((await section("models", { cheap: models.cheap, vision: models.vision })).status, 200);
		const id = await course();
		const before = await bytes(id);
		const refused = await input(id, "no-strong");
		assert.equal(refused.status, 503);
		const raw = await refused.text();
		assert.deepEqual(parseModelsRefusal(raw), ["strong"]);
		assert.deepEqual(await bytes(id), before);
		assert.equal(isTurnRunning(id), false);
		assert.equal(requests.length, 0);
		assert.equal(legacyCalls, 0);
	});

	const saved = await section("models", models);
	assert.equal(saved.status, 200, await saved.clone().text());
	assert.deepEqual((await saved.json() as { settings: { models: ModelsSettings } }).settings.models, models);
	const id = await course();
	assert.deepEqual(stores.chatStore.getChat(id)?.settings, models.strong);
	await t.test("status projections omit content and missing chats cannot read a fallback pin", async () => {
		const coverage = await getCourse(request(`/api/chats/${id}?view=coverage`), courseParams(id));
		assert.equal(coverage.status, 200);
		assert.equal(coverage.headers.get("cache-control"), "no-store");
		assert.deepEqual(Object.keys(await coverage.json() as object), ["coverage"]);
		for (const view of ["coverage", "model"]) {
			const response = await getCourse(request("/api/chats/missing?view=" + view), courseParams("missing"));
			assert.equal(response.status, 404);
			assert.deepEqual(await response.json(), { error: "Not found" });
		}
	});
	async function choose(slot: ModelSlot) {
		const selected = await updateCourse(request(`/api/chats/${id}/settings`, "PUT", slot), courseParams(id));
		assert.equal(selected.status, 200, await selected.clone().text());
		assert.deepEqual((await selected.json() as { settings: unknown }).settings, slot);
		const picker = await getCourse(request(`/api/chats/${id}?view=model`), courseParams(id));
		assert.equal(picker.status, 200);
		assert.equal(picker.headers.get("cache-control"), "no-store");
		assert.deepEqual(await picker.json(), { id, settings: slot, strong: models.strong });
	}

	await t.test("the unchanged Settings and per-course picks control provider, account, model and effort on the ordinary worker wire", async () => {
		for (const [i, [tier, slot]] of Object.entries(models).entries()) {
			if (tier !== "strong") await choose(slot);
			const tag = `formal-${tier}`;
			const ack = await input(id, tag);
			assert.equal(ack.status, 200, await ack.text());
			assert.doesNotMatch(await events(id), /"type":"error"/);
			const transcript = stores.chatStore.getChat(id)?.messages ?? [];
			assert.ok(transcript.some(message => message.id === `msg_dsh_${tag}` && message.dshInput === true));
			assert.ok(JSON.stringify(transcript.at(-1))?.includes(reply(i + 1)));
			const wire = requests[i];
			assert.ok(wire);
			assert.equal(wire.model, slot.model.id);
			assert.equal(wire.reasoning?.effort ?? wire.reasoning_effort, slot.thinkingLevel);
			assert.equal(auth[i], tier === "vision" ? "go" : "router");
			assert.match(JSON.stringify(wire.messages), new RegExp(tag));
			assert.equal(requests.length, i + 1);
		}
		assert.deepEqual(stores.chatStore.getChat(id)?.settings, models.vision);
		assert.equal(await credentialFingerprint(), bootFingerprint, "turns do not create or rewrite provider accounts");
		assert.equal(await readFile(legacyAuth, "utf8"), "{}");
		await assert.rejects(access(join(data, "dsh", "practice-home")), { code: "ENOENT" });
		assert.equal(legacyCalls, 0);
	});

	await t.test("reopening after losing the selected DSH credential never dispatches or starts a provider login", async () => {
		const before = stores.chatStore.getChat(id)?.messages ?? [];
		await shutdownDshRuntime();
		const native = await readFile(credentials, "utf8");
		const noGo = native.replace("\nrefs:\n  LH_FIXTURE_NATIVE_GO: fixture-go\n", "\nrefs: {}\n");
		assert.ok(noGo !== native, "the fixture has exactly the explicit Vision credential reference");
		await writeFile(credentials, noGo, { mode: 0o600 });
		const currentRoutes = await dshPickerModels();
		assert.ok(currentRoutes.some(route => route.provider === models.strong.model.provider && route.id === models.strong.model.id));
		assert.ok(!currentRoutes.some(route => route.provider === models.vision.model.provider && route.id === models.vision.model.id));
		const accepted = await input(id, "missing-credential");
		assert.equal(accepted.status, 200, "a late credential failure is streamed after ordinary input admission");
		const notice = await events(id);
		assert.match(notice, /"type":"error","errorText":"DSH could not complete this turn\."/);
		const after = stores.chatStore.getChat(id)?.messages ?? [];
		assert.deepEqual(after.slice(0, before.length), before);
		assert.equal(after.length, before.length + 1);
		assert.equal(after.at(-1)?.id, "msg_dsh_missing-credential");
		assert.equal(after.at(-1)?.dshInput, true);
		assert.equal(isTurnRunning(id), false);
		assert.equal(requests.length, 3);
		assert.equal(legacyCalls, 0);
		assert.equal(await readFile(legacyAuth, "utf8"), "{}");
	});

	await t.test("the same formal course with a missing native provider refuses, even while its other models remain present", async () => {
		await shutdownDshRuntime();
		await writeFile(homePatch, noTitle);
		const remaining = await dshPickerModels();
		assert.ok(remaining.some(route => route.id === models.strong.model.id && route.provider === models.strong.model.provider));
		assert.ok(!remaining.some(route => route.id === models.vision.model.id && route.provider === models.vision.model.provider));
		const before = await bytes(id);
		const refused = await input(id, "provider-removed");
		assert.equal(refused.status, 503);
		const raw = await refused.text();
		assert.match(raw, /Could not open the DSH session\. Check the runtime and model settings/);
		assert.equal(parseModelsRefusal(raw), null, "runtime refusal is not mislabeled as missing Strong or a login action");
		assert.deepEqual(await bytes(id), before);
		assert.equal(isTurnRunning(id), false);
		assert.equal(requests.length, 3);
		assert.equal(legacyCalls, 0);
	});

});
