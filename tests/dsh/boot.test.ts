import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { tutorFixture } from "./upstream.ts";

test("H19–H20: lazy server boot uses settings and reopens the same DSH session after restart and model changes", {
	timeout: 120_000,
}, async t => {
	let shutdown: (() => Promise<void>) | undefined;
	let hold = false;
	const held = Promise.withResolvers<void>();
	const { home, requests } = await tutorFixture(t, n => {
		if (hold) { held.resolve(); return; }
		return "Reply " + n;
	}, () => shutdown?.());
	const data = process.env.LH_DATA_DIR = resolve(home, "app");
	const runtime = process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	const dshHome = resolve(data, "dsh/home");
	await mkdir(dshHome, { recursive: true });
	const patch = (await readFile(resolve(home, "cordis.patch.yml"), "utf8"))
		.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY")
		.replace("provider: classroom", "provider: openrouter")
		.replace("        api: openai-completions\n", "")
		.replace("        models:\n          - id: tutor", "");
	const classroom = (await readFile(resolve(home, "cordis.patch.yml"), "utf8"))
		.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY").replace("id: tutor-test", "id: classroom-test");
	await writeFile(resolve(dshHome, "cordis.patch.yml"), patch + classroom.slice(classroom.indexOf("- insert:")));
	process.env.OPENROUTER_API_KEY = "fixture-router";
	const { shutdownDshRuntime, prepareDshChat } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { chatStore } = await import("../../src/store/chats.ts");
	const { writeSettings } = await import("../../src/store/settings.ts");
	const { runningTurn, turnFailure } = await import("../../src/server/turn-runs.ts");
	writeSettings({
		models: { strong: { model: { provider: "custom", id: "meta/muse-ember-1.1:free" }, thinkingLevel: "high" } },
		customProvider: { baseUrl: "https://openrouter.ai/api/v1" },
	});
	const { id } = await (await create(new Request("http://localhost/api/chats", {
		method: "POST", body: JSON.stringify({ title: "Algebra" }),
	}))).json();
	const send = (text: string) => POST(new Request("http://localhost/api/chat", {
		method: "POST", body: JSON.stringify({ chatId: id, input: { type: "text", text } }),
	}));
	async function turn(text: string) {
		const ack = await send(text);
		assert.equal(ack.status, 200, await ack.text());
		await new Response(runningTurn(id)?.subscribe()).text();
		assert.equal(turnFailure(id), undefined);
	}
	await turn("Start algebra");
	assert.equal(requests[0]?.model, "meta/muse-ember-1.1:free");
	await t.test("H31: DSH supplies Ember and exact reasoning options through the picker API", async () => {
		const { GET } = await import("../../app/api/models/route.ts");
		const catalog = await (await GET()).json();
		const ember = catalog.models.filter((m: { provider: string; id: string }) =>
			m.provider === "openrouter" && m.id === "meta/muse-ember-1.1:free");
		assert.equal(ember.length, 1);
		assert.ok(ember[0].supportedLevels.includes("high") && ember[0].supportedLevels.includes("max"));
		assert.equal(ember[0].cost, null);
		assert.ok(!JSON.stringify(catalog).includes("fixture-router"));
		assert.equal(requests.length, 1);
	});
	await shutdown();
	delete process.env.LH_DSH_RUNTIME_DIR;
	assert.equal((await send("unavailable")).status, 503);
	assert.equal(chatStore.getChat(id)!.messages.length, 2);
	process.env.LH_DSH_RUNTIME_DIR = runtime;
	await t.test("H29: opening the course restores a committed text reply after restart", async () => {
		const { GET } = await import("../../app/api/chats/[id]/route.ts");
		const saved = chatStore.getChat(id)!;
		const read = (suffix = "") => GET(new Request("http://localhost/api/chats/" + id + suffix), { params: Promise.resolve({ id }) });
		chatStore.saveMessages(id, saved.messages.slice(0, -1));
		await read("?view=stats");
		assert.equal(chatStore.getChat(id)!.messages.length, 1);
		const response = await read();
		assert.equal(response.status, 200);
		assert.deepEqual((await response.json()).messages, saved.messages);
		assert.deepEqual(chatStore.getChat(id)!.turns, saved.turns);
		assert.equal(requests.length, 1);
	});
	await turn("More algebra");
	assert.match(JSON.stringify(requests[1]!.messages), /Start algebra/);
	await t.test("H24: a live binding cannot bypass a missing model or disabled runtime", async () => {
		writeSettings({});
		chatStore.saveSettings(id, {});
		const missing = await send("No model");
		assert.equal(missing.status, 503);
		assert.deepEqual((await missing.json()).missing, ["strong"]);
		chatStore.saveSettings(id, { model: { provider: "openrouter", id: "openai/gpt-4o-mini" }, thinkingLevel: "off" });
		delete process.env.LH_DSH_RUNTIME_DIR;
		assert.equal((await send("Disabled")).status, 503);
		assert.equal(chatStore.getChat(id)!.messages.length, 4);
		assert.equal(requests.length, 2);
		process.env.LH_DSH_RUNTIME_DIR = runtime;
	});
	await turn("Next example");
	assert.equal(requests[2]?.model, "openai/gpt-4o-mini");
	assert.equal(chatStore.getChat(id)!.messages.length, 6);
	await t.test("H32: course and slot writes validate DSH-only models with their actual efforts", async () => {
		const { PUT: putChat } = await import("../../app/api/chats/[id]/settings/route.ts");
		const { PUT: putSection } = await import("../../app/api/settings/[section]/route.ts");
		const { readSettings } = await import("../../src/store/settings.ts");
		const request = (body: unknown) => new Request("http://localhost/settings", { method: "PUT", body: JSON.stringify(body) });
		const model = { provider: "classroom", id: "tutor" };
		const slot = { model, thinkingLevel: "max" };
		const course = { params: Promise.resolve({ id }) };
		const section = { params: Promise.resolve({ section: "models" }) };
		assert.equal((await putChat(request({ model: { ...model, id: "missing" } }), course)).status, 400);
		const selected = await putChat(request(slot), course);
		assert.equal(selected.status, 200, await selected.text());
		assert.deepEqual(chatStore.getChat(id)!.settings, { model, thinkingLevel: "off" });
		const saved = await putSection(request({ strong: slot, cheap: slot }), section);
		assert.equal(saved.status, 200, await saved.text());
		assert.deepEqual(readSettings()?.models?.cheap, { model, thinkingLevel: "off" });
		await turn("Try this route");
		assert.equal(requests.at(-1)!.model, "tutor");
	});
	await t.test("H54h: DSH background roles resolve through the shared runtime; legacy chats keep Pi", async () => {
		const { dshSubagentFor } = await import("../../src/server/dsh-runtime.ts");
		const execution = await dshSubagentFor(id, "researcher");
		assert.deepEqual(execution?.model, { provider: "classroom", id: "tutor", thinkingLevel: "off" });
		assert.equal(typeof execution?.runner.start, "function");
		const legacy = chatStore.createChat("Legacy");
		assert.equal(await dshSubagentFor(legacy.id, "researcher"), undefined);
		delete process.env.LH_DSH_RUNTIME_DIR;
		try {
			await assert.rejects(dshSubagentFor(id, "researcher"), /DSH runtime unavailable/);
		} finally {
			process.env.LH_DSH_RUNTIME_DIR = runtime;
		}
	});
	await t.test("H35–H36: side questions use the DSH route, stream, deduplicate and cancel independently", async () => {
		const { POST: ask } = await import("../../app/api/chats/[id]/side-chats/route.ts");
		const { sideChats } = await import("../../src/server/side-chat.ts");
		const post = (body: unknown) => ask(new Request("http://localhost/side-chats", {
			method: "POST", body: JSON.stringify(body),
		}), { params: Promise.resolve({ id }) });
		const record = () => chatStore.getChat(id)!;
		const before = record();
		const messageId = before.messages.at(-1)!.id;
		const first = {
			anchor: { messageId, partId: messageId + "-t0", blockIndex: 0, blockText: "Reply" },
			text: "Explain the example", quotes: ["Reply"], requestId: "side-1",
		};
		const count = requests.length;
		const response = await post(first);
		assert.equal(response.status, 200);
		const wire = await response.text();
		assert.match(wire, /"type":"text"/);
		assert.match(wire, /"type":"done"/);
		const thread = record().sideChats![0]!;
		const threadId = thread.id;
		assert.equal(thread.messages.at(-1)?.text, "Reply " + (count + 1));
		assert.equal(requests.at(-1)?.model, "tutor");
		assert.ok(!requests.at(-1)?.tools?.length);
		assert.match(JSON.stringify(requests.at(-1)?.messages), /Explain the example/);
		assert.deepEqual(record().messages, before.messages);
		assert.equal(record().turns?.length, (before.turns?.length ?? 0) + 1);
		await (await post(first)).text();
		assert.equal(requests.length, count + 1);
		hold = true;
		const pending = await post({ threadId, text: "Stop this one" });
		await held.promise;
		assert.equal(requests.length, count + 2);
		assert.ok(sideChats.stop(id, threadId));
		await pending.text();
		assert.equal(record().sideChats![0]!.messages.at(-1)?.stopped, true);
		hold = false;
		await (await post({ threadId, text: "Continue" })).text();
		assert.ok(JSON.stringify(requests.at(-1)?.messages).includes(thread.messages.at(-1)!.text));
		assert.equal(record().sideChats![0]!.messages.at(-1)?.text, "Reply " + (count + 3));
		delete process.env.LH_DSH_RUNTIME_DIR;
		assert.equal((await post({ threadId, text: "Offline" })).status, 503);
		process.env.LH_DSH_RUNTIME_DIR = runtime;
	});
	await t.test("H38: recover side delivery with the main answer and never duplicate it on resume", async () => {
		const record = () => chatStore.getChat(id)!;
		const before = record().messages.length;
		await turn("Resume the lesson");
		const saved = record().messages;
		assert.equal(saved[before]?.content, "Resume the lesson");
		const sent = JSON.stringify(requests.at(-1)!.messages);
		assert.ok(/Explain the example.*stopped this helper reply.*Resume the lesson/.test(sent));
		assert.ok(!sent.includes("side-1"));
		assert.equal(saved.filter(m => m.role === "custom" && m.customType === "side-question").length, 6);
		await shutdown!();
		chatStore.saveMessages(id, saved.slice(0, before + 1));
		const count = requests.length;
		await prepareDshChat(record());
		assert.deepEqual(record().messages, saved);
		assert.equal(requests.length, count);
		await turn("More please");
		assert.equal(JSON.stringify(requests.at(-1)!.messages).match(/Explain the example/g)?.length, 1);
	});
	await t.test("H25: a map-seeded course keeps context separate across restart", async () => {
		writeSettings({ models: { strong: { model: { provider: "openrouter", id: "openai/gpt-4o-mini" } } } });
		const graphContext = { propositions: [{ id: "map-id-25", name: "Add", statement: "Addition combines counts." }] };
		const { id: course } = await (await create(new Request("http://localhost/api/chats", {
			method: "POST", body: JSON.stringify({ title: "Map", graphContext }),
		}))).json();
		const record = () => chatStore.getChat(course)!;
		const ready = prepareDshChat(record());
		assert.ok(ready, "A map card alone is not legacy conversation history");
		assert.equal(await ready, undefined);
		for (const text of ["Use my map", "Another example"]) {
			const response = await POST(new Request("http://localhost/api/chat", {
				method: "POST", body: JSON.stringify({ chatId: course, input: { type: "text", text } }),
			}));
			assert.equal(response.status, 200, await response.text());
			await new Response(runningTurn(course)?.subscribe()).text();
			assert.equal(turnFailure(course), undefined);
			const history = JSON.stringify(requests.at(-1)!.messages);
			assert.equal(history.match(/map-id-25/g)?.length, 1);
			assert.match(history, /Addition combines counts\..*Use my map/);
			await shutdown!();
		}
		const messages = record().messages;
		assert.deepEqual(messages.map(m => m.role), ["custom", "user", "assistant", "user", "assistant"]);
		assert.doesNotMatch(JSON.stringify(messages[1]), /map-id-25/);
	});
});
