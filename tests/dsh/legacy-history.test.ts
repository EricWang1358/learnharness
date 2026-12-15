import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxText, type StreamFunction } from "@earendil-works/pi-ai";
import type { ChatRecord } from "../../src/core/contracts.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import { boundedDshLegacyContext, dshCourseHistoryKind, dshOwned, initialGraphContext, supportsDshCourse } from "../../src/server/dsh-legacy-history.ts";

import { tutorFixture } from "./upstream.ts";

const at = "2026-12-13T00:00:00.000Z";
const timestamp = Date.parse(at);
const user = { id: "legacy_input", role: "user", content: "Test my addition", timestamp } satisfies LhMessage;
const seed = { id: "graph_seed", role: "custom", customType: "graph-context", content: "Addition combines counts.", timestamp, details: null, display: true } satisfies LhMessage;
const base = { id: "legacy", title: "Addition", createdAt: at, updatedAt: at, messages: [] } satisfies ChatRecord;

test("DSH admission distinguishes new, graph-seeded, native-owned, legacy and practice records", () => {
	const cases = [
		{ record: base, kind: "empty", supported: true, owned: false },
		{ record: { ...base, messages: [seed] }, kind: "graph-seed", supported: true, owned: false },
		{ record: { ...base, messages: [user] }, kind: "legacy", supported: false, owned: false },
		{ record: { ...base, messages: [seed, user] }, kind: "legacy", supported: false, owned: false },
		{ record: { ...base, messages: [{ ...user, dshInput: true }] }, kind: "dsh-owned", supported: true, owned: true },
		{ record: { ...base, kind: "practice" }, kind: "practice", supported: false, owned: false },
	] satisfies { record: ChatRecord; kind: string; supported: boolean; owned: boolean }[];
	for (const { record, kind, supported, owned } of cases) {
		assert.equal(dshCourseHistoryKind(record), kind);
		assert.equal(supportsDshCourse(record), supported);
		assert.equal(dshOwned(record), owned);
	}
	assert.equal(initialGraphContext({ ...base, messages: [seed] }), seed.content);
	assert.equal(initialGraphContext({ ...base, messages: [seed, user] }), undefined);
});

test("legacy history uses a bounded first DSH turn only after explicit experimental enablement and a safe send", { timeout: 120_000 }, async t => {
	const previousHandoff = process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
	delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
	t.after(() => {
		if (previousHandoff === undefined) delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
		else process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = previousHandoff;
	});
	let shutdown: (() => Promise<void>) | undefined;
	let hold = false;
	const held = Promise.withResolvers<void>();
	const { home, requests } = await tutorFixture(t, n => {
		if (hold) { held.resolve(); return; }
		return "Fixture lesson reply " + n;
	}, () => shutdown?.());
	const data = process.env.LH_DATA_DIR = join(home, "app");
	const dir = process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	const { chatStore } = await import("../../src/store/chats.ts");
	const { bindDshChat } = await import("../../src/server/dsh-chat.ts");
	const { prepareDshChat, shutdownDshRuntime, startLegacyDshTurn } = await import("../../src/server/dsh-runtime.ts");
	const { sideChats } = await import("../../src/server/side-chat.ts");
	const { runningTurn } = await import("../../src/server/turn-runs.ts");
	const { writeSettings } = await import("../../src/store/settings.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	shutdown = shutdownDshRuntime;
	const { pendingQuestionOf } = await import("../../src/core/native-messages.ts");
	const { newSideQuestion, newSideThread } = await import("../../src/core/side-chat.ts");
	const { GET } = await import("../../app/api/chats/[id]/route.ts");
	const assistant = {
		id: "legacy_pose", role: "assistant", api: "openai-completions", provider: "openrouter", model: "example-local-fixture",
		content: [
			{ type: "text", text: "Think in pairs." },
			{ type: "toolCall", id: "legacy_call", name: "probe", arguments: {
				question: "2 + 2?", explanation: "Two pairs.", correctAnswer: "four",
				options: [{ value: "four", label: "4" }, { value: "five", label: "5" }],
			} },
		],
		stopReason: "toolUse", timestamp,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	} satisfies LhMessage;
	const { id } = chatStore.createChat("Addition", undefined, { messages: [seed, user, assistant] });
	const thread = newSideThread({ messageId: assistant.id, partId: assistant.id + "-t0", blockIndex: 0, blockText: "Think in pairs." }, at);
	thread.messages.push(newSideQuestion("Can I count out loud?", [], at));
	chatStore.updateSideChats(id, () => [thread]);
	chatStore.appendTurnUsage(id, {
		id: "legacy_usage", messageId: assistant.id, at, model: "openrouter:example-local-fixture",
		steps: [{ inputTokens: 9, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }],
	});
	const file = join(data, "chats", id + ".json");
	const before = await readFile(file, "utf-8");
	const record = chatStore.getChat(id)!;
	assert.equal(dshCourseHistoryKind(record), "legacy");
	assert.equal(prepareDshChat(record), undefined);
	// No host method may be read, much less open a session, for old history.
	const unopened = new Proxy({} as Parameters<typeof bindDshChat>[0], {
		get: () => assert.fail("legacy admission accessed the DSH host"),
	});
	await assert.rejects(bindDshChat(unopened, id, { provider: "classroom", model: "tutor" }), /requires migration/);
	const pending = pendingQuestionOf(record.messages);
	assert.equal(pending?.messageId, "legacy_pose");
	assert.equal(pending?.contentIndex, 1);
	assert.equal(pending?.toolCallId, "legacy_call");
	for (let i = 0; i < 2; i++) {
		const response = await GET(new Request("http://localhost/api/chats/" + id), { params: Promise.resolve({ id }) });
		assert.equal(response.status, 200);
		const loaded = await response.json();
		assert.deepEqual(loaded.messages, record.messages);
		assert.deepEqual(pendingQuestionOf(loaded.messages), pending);
		assert.deepEqual(loaded.sideChats[0].anchor, thread.anchor);
		assert.deepEqual(loaded.turns, record.turns);
	}
	assert.equal(await readFile(file, "utf-8"), before);
	const input = { type: "text" as const, text: "Continue", requestId: "first-legacy-send" };
	assert.equal(await startLegacyDshTurn(record, input, sideChats), undefined);
	assert.equal(existsSync(join(data, "dsh")), false);

	const plainReply = {
		...assistant, stopReason: "stop", content: [
			{ type: "thinking", thinking: "private historical reasoning" },
			{ type: "text", text: "Preserve this explanation." },
		],
	} satisfies LhMessage;
	const messages = [user, plainReply];
	const original = { ...base, messages };
	assert.match(boundedDshLegacyContext(original) ?? "", /Preserve this explanation/);
	assert.doesNotMatch(boundedDshLegacyContext(original) ?? "", /private historical reasoning|legacy_pose/);
	assert.equal(boundedDshLegacyContext({ ...original, sideChats: [thread] }), undefined);
	assert.equal(boundedDshLegacyContext({ ...original, messages: [user, assistant] }), undefined);
	assert.equal(boundedDshLegacyContext({ ...original, messages: [{ ...user, content: "你".repeat(20_000) }, plainReply] }), undefined);
	assert.equal(boundedDshLegacyContext({ ...original, messages: [user, { ...plainReply, id: user.id }] }), undefined);

	writeSettings({ models: { strong: { model: { provider: "classroom", id: "tutor" }, thinkingLevel: "off" } } });
	const send = (chatId: string, event = input, view = "classroom-main") => POST(new Request("http://localhost/api/chat", {
		method: "POST", body: JSON.stringify({ chatId, input: event }), headers: { "x-lh-view": view },
	}));
	const drain = (chatId: string) => new Response(runningTurn(chatId)?.subscribe()).text();
	const reopen = (chatId: string) => GET(new Request("http://localhost/api/chats/" + chatId), { params: Promise.resolve({ id: chatId }) });

	await t.test("by default and with a non-exact value, the original engine still teaches without initializing DSH", async () => {
		const { piModels } = await import("../../src/agent/models.ts");
		const faux = createFauxCore({});
		const model = { ...faux.getModel(), provider: "classroom", id: "tutor" };
		const reply = "The original lesson continues.";
		faux.setResponses(Array.from({ length: 2 }, () => fauxAssistantMessage([fauxText(reply)])));
		const contexts: unknown[] = [];
		const stream: StreamFunction = (route, context, options) => {
			contexts.push(structuredClone(context));
			return faux.streamSimple(route, context, options);
		};
		piModels().setProvider(createProvider({
			id: model.provider, models: [model],
			auth: { apiKey: { name: "offline fixture", resolve: async () => ({ auth: {} }) } },
			api: { stream, streamSimple: stream },
		}));
		try {
			for (const value of [undefined, "true"]) {
				if (value === undefined) delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
				else process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = value;
				const course = chatStore.createChat("Continue in the original engine", undefined, { messages });
				const response = await send(course.id);
				assert.equal(response.status, 200, await response.text());
				assert.doesNotMatch(await drain(course.id), /"type":"error"/);
				const saved = chatStore.getChat(course.id)!;
				assert.deepEqual(saved.messages.slice(0, 2), messages);
				assert.equal(saved.messages[2]?.role, "user");
				assert.notEqual(saved.messages[2]?.id, "msg_dsh_first-legacy-send");
				assert.equal(dshOwned(saved), false);
				assert.match(JSON.stringify(saved.messages.at(-1)), /The original lesson continues/);
				assert.equal(existsSync(join(data, "dsh")), false, "must not start the worker or create a DSH log");
			}
		} finally {
			piModels().deleteProvider(model.provider);
			delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
		}
		assert.equal(contexts.length, 2);
		assert.doesNotMatch(JSON.stringify(contexts), /Prior lesson dialogue/);
		assert.equal(requests.length, 0);
	});

	const homeDirectory = join(data, "dsh", "home");
	await mkdir(homeDirectory, { recursive: true });
	const patch = (await readFile(join(home, "cordis.patch.yml"), "utf-8"))
		.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY")
		.replace("          - id: tutor", "          - id: tutor\n            contextWindow: 65536");
	await writeFile(join(homeDirectory, "cordis.patch.yml"), patch);
	process.env.OPENROUTER_API_KEY = "fixture-router";
	process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = "1";

	await t.test("pending side delivery or questions don't transfer ownership", async () => {
		const withSide = chatStore.createChat("Side not delivered", undefined, { messages });
		chatStore.updateSideChats(withSide.id, () => [thread]);
		assert.equal(await startLegacyDshTurn(chatStore.getChat(withSide.id)!, input, sideChats), undefined);
		const withQuestion = chatStore.createChat("Question not answered", undefined, { messages: [user, assistant] });
		assert.equal(await startLegacyDshTurn(chatStore.getChat(withQuestion.id)!, input, sideChats), undefined);
		assert.equal(requests.length, 0);
	});

	await t.test("a new send injects archive once, preserves old records, recovers its receipt and deduplicates", async () => {
		const course = chatStore.createChat("Legacy text", undefined, { messages });
		const old = chatStore.getChat(course.id)!;
		const post = await send(course.id);
		assert.equal(post.status, 200, await post.text());
		assert.doesNotMatch(await drain(course.id), /"type":"error"/);
		assert.equal(requests.length, 1);
		const wire = JSON.stringify(requests[0]!.messages);
		assert.match(wire, /Prior lesson dialogue/);
		assert.match(wire, /Preserve this explanation/);
		assert.doesNotMatch(wire, /private historical reasoning/);
		const persisted = chatStore.getChat(course.id)!;
		assert.deepEqual(persisted.messages.slice(0, 2), old.messages);
		assert.equal(persisted.messages[2]!.id, "msg_dsh_first-legacy-send");
		assert.equal(persisted.messages[2]!.role, "user");
		assert.equal(persisted.messages.filter(message => message.id === persisted.messages[2]!.id).length, 1);
		assert.ok(dshOwned(persisted));
		const settled = persisted.messages.at(-1)!;
		assert.equal(settled.role, "assistant");

		await shutdownDshRuntime();
		const beforeReply = persisted.messages.slice(0, -1);
		const changed = [{ ...user, content: "Edited historical context" }, ...beforeReply.slice(1)];
		chatStore.saveMessages(course.id, changed);
		const mismatched = await reopen(course.id);
		assert.deepEqual((await mismatched.json()).messages, changed, "a matching inputId cannot repair a different source prefix");
		const originalInput = beforeReply.at(-1);
		assert.ok(originalInput?.role === "user");
		const editedInput = [...beforeReply.slice(0, -1), { ...originalInput, content: "Edited first request" }];
		chatStore.saveMessages(course.id, editedInput);
		const wrongRequest = await reopen(course.id);
		assert.deepEqual((await wrongRequest.json()).messages, editedInput, "a matching inputId cannot repair a different request body");
		assert.equal(requests.length, 1);
		chatStore.saveMessages(course.id, beforeReply);
		delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
		try {
			const response = await reopen(course.id);
			assert.equal(response.status, 200);
			assert.deepEqual((await response.json()).messages, persisted.messages, "switching off new handoffs does not disable receipt recovery");
			assert.deepEqual(chatStore.getChat(course.id)!.turns, persisted.turns);
			assert.equal((await send(course.id)).status, 200);
			assert.equal((await send(course.id, { ...input, text: "Same ID, changed payload" })).status, 400);
			assert.equal(requests.length, 1);
			assert.deepEqual(chatStore.getChat(course.id)!.messages, persisted.messages);
			assert.equal((await send(course.id, { ...input, requestId: "next-legacy-send" })).status, 200);
			assert.doesNotMatch(await drain(course.id), /"type":"error"/);
			assert.equal(requests.length, 2);
			assert.equal(JSON.stringify(requests[1]!.messages).match(/Prior lesson dialogue/g)?.length, 1);
		} finally { process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = "1"; }

		await shutdownDshRuntime();
		delete process.env.LH_DSH_RUNTIME_DIR;
		try {
			assert.equal((await send(course.id, { ...input, requestId: "offline-legacy-send" })).status, 503);
			assert.equal(requests.length, 2);
		} finally { process.env.LH_DSH_RUNTIME_DIR = dir; }
	});

	await t.test("initial persistence failure discards the unflushed lease so the same request succeeds after restart", async () => {
		const course = chatStore.createChat("Failed write", undefined, { messages });
		const path = join(data, "chats", course.id + ".json");
		const beforeFailure = await readFile(path, "utf-8");
		const save = chatStore.saveMessages;
		let attempted = false;
		chatStore.saveMessages = (id, history, options) => {
			if (id === course.id) {
				attempted = true;
				assert.equal(options?.requireAtomic, true);
				throw new Error("simulated disk failure");
			}
			return save(id, history, options);
		};
		try { assert.equal((await send(course.id)).status, 500); }
		finally { chatStore.saveMessages = save; }
		assert.ok(attempted);
		assert.equal(await readFile(path, "utf-8"), beforeFailure);
		assert.equal(runningTurn(course.id), undefined);
		assert.equal(requests.length, 2);
		assert.equal(dshOwned(chatStore.getChat(course.id)!), false);
		await shutdownDshRuntime();
		const retry = await send(course.id);
		assert.equal(retry.status, 200, await retry.text());
		assert.doesNotMatch(await drain(course.id), /"type":"error"/);
		const migrated = chatStore.getChat(course.id)!;
		assert.deepEqual(migrated.messages.slice(0, 2), messages);
		assert.equal(migrated.messages[2]?.id, "msg_dsh_first-legacy-send");
		assert.equal(requests.length, 3);
		assert.equal((await send(course.id)).status, 200);
		assert.equal(requests.length, 3);
	});

	await t.test("app-only ownership after a lost publication is readable, not authority to replay", async () => {
		const course = chatStore.createChat("App-only first write", undefined, { messages });
		const save = chatStore.saveMessages;
		chatStore.saveMessages = (id, history, options) => {
			save(id, history, options);
			if (id === course.id) delete process.env.LH_DSH_RUNTIME_DIR; // drive the real post-write, pre-publish ownership fence
		};
		try { assert.equal((await send(course.id)).status, 503); }
		finally {
			chatStore.saveMessages = save;
			process.env.LH_DSH_RUNTIME_DIR = dir;
		}
		const persisted = chatStore.getChat(course.id)!;
		assert.deepEqual(persisted.messages.slice(0, 2), messages);
		assert.equal(persisted.messages[2]?.id, "msg_dsh_first-legacy-send");
		assert.ok(dshOwned(persisted));
		await shutdownDshRuntime();
		delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
		try {
			const response = await reopen(course.id);
			assert.equal(response.status, 200);
			assert.deepEqual((await response.json()).messages, persisted.messages);
			assert.equal((await send(course.id)).status, 503);
			assert.equal((await send(course.id, { ...input, requestId: "blocked-app-only" })).status, 503);
		} finally { process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = "1"; }
		assert.deepEqual(chatStore.getChat(course.id)!.messages, persisted.messages);
		assert.equal(requests.length, 3);
	});

	await t.test("an uncertain migrated send is retained and never sent again automatically", async () => {
		const course = chatStore.createChat("Uncommitted native request", undefined, { messages });
		const previousRequests = requests.length;
		hold = true;
		try {
			assert.equal((await send(course.id)).status, 200);
			await held.promise;
			const parallelRetry = await send(course.id, input, "classroom-peer");
			assert.equal(parallelRetry.status, 200);
			assert.equal(parallelRetry.headers.get("x-lh-fork"), null);
			const beforePeer = chatStore.listChats().length;
			const another = await send(course.id, { ...input, requestId: "another-during-handoff" }, "classroom-peer");
			assert.equal(another.status, 409);
			assert.equal(another.headers.get("x-lh-fork"), null);
			assert.equal(chatStore.listChats().length, beforePeer);
			assert.equal(requests.length, previousRequests + 1);
			const run = runningTurn(course.id);
			assert.ok(run);
			run.abort();
			await drain(course.id);
		} finally { hold = false; }
		assert.equal(requests.length, previousRequests + 1);
		const fresh = chatStore.getChat(course.id)!;
		assert.deepEqual(fresh.messages.slice(0, 2), messages);
		assert.equal(fresh.messages.length, 3);
		assert.ok(dshOwned(fresh));
		const duplicate = await send(course.id);
		assert.equal(duplicate.status, 503);
		assert.match(await duplicate.text(), /has not confirmed/);
		const next = await send(course.id, { ...input, requestId: "blocked-after-uncertain" });
		assert.equal(next.status, 503);
		assert.match(await next.text(), /has not confirmed/);
		assert.equal(requests.length, previousRequests + 1);
	});
});
