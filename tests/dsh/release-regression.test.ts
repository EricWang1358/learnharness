import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { EmissionStats } from "../../src/core/graph.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import { tutorFixture } from "./upstream.ts";

test("a migrated legacy lesson keeps its historical graph anchors on the DSH extraction route", {
	timeout: 120_000,
}, async t => {
	const previousHandoff = process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
	process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = "1";
	t.after(() => {
		if (previousHandoff === undefined) delete process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL;
		else process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL = previousHandoff;
	});
	const teacherId = "prior-tutor";
	const teacherText = "A tally retains its value when no item is added.";
	const learnerText = "Can we count the empty part without adding to the tally?";
	const replyText = "An empty group contributes no items.";
	const statement = "Adding an empty group does not alter an item count.";

	let shutdown: (() => Promise<void>) | undefined;
	const { home, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return replyText;
		if (attempt === 2) return {
			name: "submit_findings",
			input: {
				propositions: [{ id: "p1", name: "Empty group addition", statement, messageId: teacherId }],
				chains: [],
			},
		};
		if (attempt === 3) return { name: "submit_review", input: { links: [] } };
		return "Unexpected extra request.";
	}, () => shutdown?.());

	const data = process.env.LH_DATA_DIR = resolve(home, "app");
	process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	process.env.LH_AUTH_FILE = resolve(home, "auth.json");
	process.env.OPENROUTER_API_KEY = "fixture-router";
	await writeFile(process.env.LH_AUTH_FILE, "{}");
	const patch = (await readFile(resolve(home, "cordis.patch.yml"), "utf8"))
		.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY")
		.replace("          - id: tutor", "          - id: tutor\n            contextWindow: 65536");
	const dshHome = resolve(data, "dsh/home");
	await mkdir(dshHome, { recursive: true });
	await writeFile(resolve(dshHome, "cordis.patch.yml"), patch);

	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { POST: extract } = await import("../../app/api/graph/coverage/extract/route.ts");
	const { extraction, stores: { chatStore, graphStore, settingsStore } } = await import("../../src/server/index.ts");

	const slot = { model: { provider: "classroom", id: "tutor" }, thinkingLevel: "off" } as const;
	settingsStore.writeSettings({ version: 1, models: { strong: slot, cheap: slot } });
	const history: LhMessage[] = [
		{ id: "prior-learner", role: "user", content: learnerText, timestamp: 1 },
		{
			id: teacherId, role: "assistant", content: [{ type: "text", text: teacherText }], timestamp: 2,
			api: "openai-completions", provider: "openrouter", model: "retired-fixture", stopReason: "stop",
			usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	];
	const { id } = chatStore.createChat("Counting empty groups", undefined, { messages: history });
	const request = (path: string, body: unknown) => new Request("http://localhost" + path, {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
	});
	const message = { type: "text", text: "How should I handle empty groups next?", requestId: "manual-release-check" };
	const accepted = await send(request("/api/chat", { chatId: id, input: message }));
	assert.equal(accepted.status, 200, await accepted.text());
	const settled = await stream(new Request("http://localhost/api/chats/" + id + "/stream"), {
		params: Promise.resolve({ id }),
	});
	assert.equal(settled.status, 200);
	assert.match(await settled.text(), /\[DONE\]/);

	const afterSend = chatStore.getChat(id);
	assert.ok(afterSend);
	assert.deepEqual(afterSend.messages.slice(0, history.length), history);
	assert.equal(afterSend.messages.length, history.length + 2);
	assert.equal(afterSend.messages[2]?.id, "msg_dsh_manual-release-check");
	assert.equal(afterSend.messages[2]?.dshInput, true);
	const reply = afterSend.messages.at(-1);
	assert.ok(reply?.role === "assistant");
	assert.equal(reply.api, "dsh");
	assert.match(JSON.stringify(reply.content), /An empty group contributes no items/);
	assert.equal(requests.length, 1, "the first DSH reply must not start a graph extraction");
	assert.match(JSON.stringify(requests[0]?.messages), /Prior lesson dialogue/);
	assert.deepEqual(graphStore.readNodes(), []);

	// Keep the actual route and pipeline. Observe the live job's completion
	// promise instead of sleeping or reading intermediate coverage.
	const jobs = new Map<string, Promise<EmissionStats>>();
	const startExtraction = extraction.startExtraction;
	t.mock.method(extraction, "startExtraction", async (chatId: string) => {
		const result = await startExtraction(chatId);
		if (result.status === "started") jobs.set(chatId, result.done);
		return result;
	});
	const start = () => extract(request("/api/graph/coverage/extract", { chatId: id }));
	const queued = await start();
	assert.equal(queued.status, 202, await queued.text());
	const done = jobs.get(id);
	assert.ok(done);
	assert.equal((await done).nodes, 1);

	assert.equal(requests.length, 3, "the extractor and auditor each use a single DSH step");
	assert.ok(requests.every(entry => entry.model === "tutor"));
	assert.deepEqual(requests[1]?.tools.map(tool => tool.function.name), ["submit_findings"]);
	assert.ok(requests[2]?.tools.some(tool => tool.function.name === "submit_review"));
	const transcript = JSON.stringify(requests[1]?.messages);
	assert.equal(transcript.split("TEACHER [" + teacherId + "] " + teacherText).length - 1, 1);
	assert.equal(transcript.split("TEACHER [" + reply.id + "] " + replyText).length - 1, 1);
	assert.doesNotMatch(transcript, /Prior lesson dialogue/);
	assert.ok(!transcript.includes(learnerText));
	assert.deepEqual(graphStore.readNodes().map(node => ({ statement: node.statement, provenance: node.provenance })), [
		{ statement, provenance: [{ chatId: id, messageId: teacherId }] },
	]);
	const coverage = graphStore.readCoverage().filter(entry => entry.chatId === id);
	assert.equal(coverage.length, 2, "coverage records each teacher passage, not each batch");
	assert.equal(new Set(coverage.map(entry => entry.fp)).size, 2);
	assert.deepEqual(chatStore.getChat(id)?.messages, afterSend.messages);
	const repeated = await start();
	assert.equal(repeated.status, 200);
	assert.deepEqual(await repeated.json(), { started: false });
	assert.equal(requests.length, 3);
});
