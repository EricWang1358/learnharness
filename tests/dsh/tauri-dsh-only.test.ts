import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxText, fauxToolCall, type StreamFunction } from "@earendil-works/pi-ai";
import type { TurnInput } from "../../src/core/input-events.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import type { PluginQuestionSnapshot } from "../../src/core/plugin-questions.ts";
import { tutorFixture } from "./upstream.ts";

test("marked Tauri courses fail closed, while healthy courses use only DSH", { timeout: 60_000 }, async t => {
	const dshReply = "DSH explains addition.";
	const piReply = "The existing non-Tauri engine explains addition.";
	let shutdown: (() => Promise<void>) | undefined;
	const { home, requests } = await tutorFixture(t, () => dshReply, () => shutdown?.());
	const data = process.env.LH_DATA_DIR = join(home, "app");
	const directory = process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	const auth = process.env.LH_AUTH_FILE = join(home, "auth.json");
	const secret = process.env.LH_DESKTOP_API_SECRET = "e".repeat(64);
	process.env.LH_DESKTOP_SERVER = "1";
	process.env.LH_TAURI_SERVICE_BRIDGE = "1";
	process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = "1";
	process.env.DSH_TELEMETRY_DISABLED = "1";
	process.env.OPENROUTER_API_KEY = "fixture-router";
	await writeFile(auth, "{}");

	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: read } = await import("../../app/api/chats/[id]/route.ts");
	const { handleChatInput } = await import("../../src/server/chat-handler.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { piModels } = await import("../../src/agent/models.ts");
	const { pluginQuestionCompatibilityAppends } = await import("../../src/server/plugin-questions.ts");
	shutdown = shutdownDshRuntime;

	const faux = createFauxCore({});
	const model = { ...faux.getModel(), provider: "classroom", id: "tutor" };
	faux.setResponses([fauxAssistantMessage([fauxText(piReply)]), fauxAssistantMessage([fauxText(piReply)])]);
	let piCalls = 0;
	const offlinePi: StreamFunction = (route, context, options) => {
		piCalls++;
		return faux.streamSimple(route, context, options);
	};
	piModels().setProvider(createProvider({
		id: model.provider, models: [model],
		auth: { apiKey: { name: "offline fixture", resolve: async () => ({ auth: {} }) } },
		api: { stream: offlinePi, streamSimple: offlinePi },
	}));
	t.after(() => { piModels().deleteProvider(model.provider); });
	settingsStore.writeSettings({ version: 1, models: {
		strong: { model: { provider: model.provider, id: model.id }, thinkingLevel: "off" },
	} });

	const request = (path: string, body?: unknown, view?: string) => new Request("http://localhost" + path, {
		...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
		headers: { "x-learnharness-desktop": secret, ...(view ? { "x-lh-view": view } : {}) },
	});
	const input = { type: "text", text: "What does adding zero do?", requestId: "new-course-request" } as const;
	const send = (chatId: string, event: TurnInput = input, view?: string) => POST(request("/api/chat", { chatId, input: event }, view));
	const params = (id: string) => ({ params: Promise.resolve({ id }) });
	const snapshot = (id: string) => chatStore.getChat(id)!;
	const bytes = (id: string) => readFile(join(data, "chats", id + ".json"));
	const load = (id: string) => read(request("/api/chats/" + id), params(id));
	const readSse = async (id: string) => (await stream(request(`/api/chats/${id}/stream`), params(id))).text();
	const fresh = async () => {
		const response = await create(request("/api/chats", { title: "Arithmetic" }));
		assert.equal(response.status, 200);
		return (await response.json() as { id: string }).id;
	};
	const incompatibleLegacy = {
		protocolVersion: 1, pluginId: "fixture", typeId: "arithmetic", label: "Arithmetic question",
		variant: "probe", questionId: "old-plugin-question", contractVersion: 1,
		occurrence: { messageId: "old-pose", contentIndex: 0, toolCallId: "old-call", toolName: "plugin_math" },
		input: { question: "Add zero.", payload: {} }, questionSchema: { type: "object" }, answerSchema: { type: "string" },
		showThinking: false, requiresAnswerRefinement: false,
	} satisfies PluginQuestionSnapshot;
	const problem = {
		...fauxAssistantMessage([fauxToolCall("plugin_math", incompatibleLegacy.input, { id: "old-call" })], { stopReason: "toolUse" }),
		id: "old-pose", lhQuestions: { "0": incompatibleLegacy },
	} as LhMessage;
	const oldMessages: LhMessage[] = [
		{ id: "old-input", role: "user", content: "Old arithmetic practice", timestamp: 1 },
		{ ...fauxAssistantMessage([fauxText("Original notes about addition.")]), id: "old-reply" } as LhMessage,
	];

	await t.test("missing runtime directory, missing worker, or malformed bridge never writes or calls Pi", async () => {
		const id = await fresh();
		const original = await bytes(id);
		let builds = 0;
		const build = () => { builds++; return assert.fail("Pi agent was constructed in marked Tauri"); };
		const observeUnavailable = async () => {
			const res = await send(id, input, "window-one");
			assert.equal(res.status, 503, await res.text());
			assert.equal((await handleChatInput(id, input, build)).status, 503);
			assert.deepEqual(await bytes(id), original);
			assert.equal(isTurnRunning(id), false);
		};
		try {
			delete process.env.LH_DSH_RUNTIME_DIR;
			await observeUnavailable();
			process.env.LH_DSH_RUNTIME_DIR = join(home, "not-installed");
			await observeUnavailable();
			process.env.LH_DSH_RUNTIME_DIR = directory;
			process.env.LH_DESKTOP_API_SECRET = "misconfigured";
			await observeUnavailable();
			process.env.LH_DESKTOP_API_SECRET = secret;
			process.env.LH_DESKTOP_SERVER = "0";
			await observeUnavailable();
		} finally {
			process.env.LH_DESKTOP_API_SECRET = secret;
			process.env.LH_DESKTOP_SERVER = "1";
			process.env.LH_DSH_RUNTIME_DIR = directory;
		}
		assert.equal(builds, 0);
		assert.equal(piCalls, 0);
		assert.equal(requests.length, 0);
		await assert.rejects(access(join(data, "dsh")), { code: "ENOENT" });
	});

	await t.test("a marked old live course is refused before plugin reconciliation or experimental migration", async () => {
		const { id } = chatStore.createChat("Previous course", undefined, { messages: [...oldMessages, problem] });
		const globals = globalThis as typeof globalThis & { __lhPlugins?: unknown };
		const previous = globals.__lhPlugins;
		let reconciliations = 0;
		globals.__lhPlugins = {
			ready: Promise.resolve(),
			host: { resolveQuestionType() { reconciliations++; return { status: "incompatible" }; } },
		};
		try {
			const original = await bytes(id);
			assert.equal(pluginQuestionCompatibilityAppends(snapshot(id), () => ({ status: "incompatible" })).length, 1,
				"the saved question would be changed by compatibility reconciliation");
			for (const value of [{ ...input, requestId: undefined }, input]) {
				const refused = await send(id, value, "window-one");
				assert.equal(refused.status, 409, await refused.clone().text());
				assert.match(await refused.text(), /read-only/);
			}
			assert.deepEqual(await bytes(id), original);
			assert.equal(reconciliations, 0);
			assert.equal(piCalls, 0);
			assert.equal(requests.length, 0);
			await assert.rejects(access(join(data, "dsh")), { code: "ENOENT" });
		} finally { globals.__lhPlugins = previous; }
	});

	await t.test("the original POST and SSE use locked DSH and an owned course safely repairs a reply", async () => {
		const homeDirectory = join(data, "dsh", "home");
		await mkdir(homeDirectory, { recursive: true });
		const patch = (await readFile(join(home, "cordis.patch.yml"), "utf8")).replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY");
		await writeFile(join(homeDirectory, "cordis.patch.yml"), patch);
		const id = await fresh();
		const response = await send(id, input, "window-one");
		assert.equal(response.status, 200, await response.text());
		assert.doesNotMatch(await readSse(id), /"type":"error"/);
		const settled = snapshot(id);
		assert.equal(settled.messages[0]?.dshInput, true);
		assert.equal(settled.messages[0]?.id, "msg_dsh_new-course-request");
		assert.match(JSON.stringify(settled.messages.at(-1)), /DSH explains addition/);
		assert.equal(requests.length, 1);
		assert.equal(piCalls, 0);

		await shutdownDshRuntime();
		chatStore.saveMessages(id, settled.messages.slice(0, 1));
		const pending = await bytes(id);
		delete process.env.LH_DSH_RUNTIME_DIR;
		try {
			assert.equal((await load(id)).status, 200, "offline history remains readable");
			assert.equal((await send(id, input, "window-one")).status, 503, "a repeat request is not an offline bypass");
		} finally { process.env.LH_DSH_RUNTIME_DIR = directory; }
		assert.deepEqual(await bytes(id), pending);
		assert.equal((await load(id)).status, 200);
		assert.deepEqual(snapshot(id).messages, settled.messages);
		assert.deepEqual(snapshot(id).turns, settled.turns);
		assert.equal(requests.length, 1, "the committed DSH receipt, not another model call, repairs history");

		const next = await send(id, { ...input, requestId: "second-course-request" });
		assert.equal(next.status, 200, await next.text());
		assert.doesNotMatch(await readSse(id), /"type":"error"/);
		assert.equal(requests.length, 2);
		assert.equal(piCalls, 0);
		assert.ok(requests.every(request => request.model === "tutor"));
	});

	await t.test("Electron and browser configurations preserve the existing Pi flow", async () => {
		await shutdownDshRuntime();
		process.env.LH_TAURI_SERVICE_BRIDGE = "0";
		delete process.env.LH_DSH_RUNTIME_DIR;
		try {
			for (const desktop of [true, false]) {
				if (!desktop) {
					delete process.env.LH_DESKTOP_SERVER;
					delete process.env.LH_DESKTOP_API_SECRET;
				}
				const { id } = chatStore.createChat("Non-Tauri course", undefined, { messages: oldMessages });
				const res = await send(id);
				assert.equal(res.status, 200, await res.text());
				assert.doesNotMatch(await readSse(id), /"type":"error"/);
				const messages = snapshot(id).messages;
				assert.deepEqual(messages.slice(0, oldMessages.length), oldMessages);
				assert.ok(!messages.some(message => message.dshInput));
				assert.match(JSON.stringify(messages.at(-1)), /existing non-Tauri engine/);
			}
		} finally {
			process.env.LH_DESKTOP_SERVER = "1";
			process.env.LH_DESKTOP_API_SECRET = secret;
			process.env.LH_TAURI_SERVICE_BRIDGE = "1";
			process.env.LH_DSH_RUNTIME_DIR = directory;
		}
		assert.equal(piCalls, 2);
		assert.equal(requests.length, 2);
	});
});
