import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { EmissionStats } from "../../src/core/graph.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import { tutorFixture } from "./upstream.ts";

const teacherId = "teacher-passage";
const learnerId = "learner-message";
const teacherText = "The teacher explains why an integer plus zero stays unchanged.";
const learnerText = "A private learner note outside the extractable transcript.";
const statement = "Zero is the additive identity for integers.";
const findings = (messageId: string) => ({
	name: "submit_findings",
	input: { propositions: [{ id: "p1", name: "Additive identity", statement, messageId }], chains: [] },
});

test("DSH-owned classroom extraction uses the graph and activity routes without a Pi fallback", {
	timeout: 120_000,
}, async t => {
	let shutdown: (() => Promise<void>) | undefined;
	const held = Promise.withResolvers<void>();
	const { home, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return findings(learnerId);
		if (attempt === 2) return findings(teacherId);
		if (attempt === 3) return { name: "find_candidates", input: { propositions: [{ id: "p1" }] } };
		if (attempt === 4) return { name: "submit_review", input: { links: [] } };
		if (attempt === 5) return findings(teacherId);
		held.resolve();
		return undefined;
	}, () => shutdown?.());

	const data = process.env.LH_DATA_DIR = resolve(home, "app");
	const runtime = process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	const auth = process.env.LH_AUTH_FILE = resolve(home, "auth.json");
	process.env.DSH_TELEMETRY_DISABLED = "1";
	process.env.OPENROUTER_API_KEY = "fixture-router";
	await writeFile(auth, "{}");
	const patch = (await readFile(resolve(home, "cordis.patch.yml"), "utf8"))
		.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY");
	const dshHome = resolve(data, "dsh/home");
	await mkdir(dshHome, { recursive: true });
	await writeFile(resolve(dshHome, "cordis.patch.yml"), patch);
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { POST: startRoute } = await import("../../app/api/graph/coverage/extract/route.ts");
	const { POST: abortRoute } = await import("../../app/api/activity/abort/route.ts");
	const { extraction, sessionCoverage, stores: { chatStore, graphStore, settingsStore } } =
		await import("../../src/server/index.ts");
	const models = { cheap: { model: { provider: "classroom", id: "tutor" }, thinkingLevel: "off" as const } };
	settingsStore.writeSettings({ version: 1, models });
	function course() {
		const record = chatStore.createChat("Integer arithmetic");
		const messages: LhMessage[] = [
			{ id: learnerId, role: "user", content: learnerText, timestamp: 1, dshInput: true },
			{
				id: teacherId, role: "assistant", content: [{ type: "text", text: teacherText }], timestamp: 2,
				api: "openai-completions", provider: "classroom", model: "tutor", stopReason: "stop",
				usage: {
					input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		];
		chatStore.saveMessages(record.id, messages);
		return record.id;
	}
	const request = (path: string, body: unknown) => new Request("http://localhost" + path, {
		method: "POST", body: JSON.stringify(body),
	});
	const start = (chatId: string) => startRoute(request("/api/graph/coverage/extract", { chatId }));
	const admitted = new Map<string, Promise<EmissionStats>>();
	const realStart = extraction.startExtraction;
	t.mock.method(extraction, "startExtraction", async (chatId: string) => {
		const result = await realStart(chatId);
		if (result.status === "started") admitted.set(chatId, result.done);
		return result;
	});
	async function admit(chatId: string) {
		admitted.delete(chatId);
		const response = await start(chatId);
		assert.equal(response.status, 202, await response.text());
		const done = admitted.get(chatId);
		assert.ok(done, "the route admitted an actual extraction");
		return { done };
	}

	await t.test("preserves anchor validation, graph-only auditor tools, usage, and exactly one coverage entry", async () => {
		const id = course();
		const { done } = await admit(id);
		assert.equal((await done).nodes, 1);
		assert.equal(requests.length, 4, "each valid submit terminates its isolated stage");
		assert.ok(requests.every(r => r.model === "tutor"));
		assert.deepEqual(requests[0]?.tools.map(tool => tool.function.name), ["submit_findings"]);
		const sent = (i: number) => JSON.stringify(requests[i]?.messages);
		assert.ok(sent(0).includes(`TEACHER [${teacherId}] ${teacherText}`));
		assert.ok(!sent(0).includes(learnerText));
		assert.match(sent(1), /not a passage of THIS stretch/);
		assert.ok(!sent(2).includes(teacherText) && !sent(2).includes(learnerText));
		assert.ok(sent(2).includes(statement));
		assert.ok(requests[2]?.tools.some(tool => tool.function.name === "find_candidates"));
		assert.ok(!requests[2]?.tools.some(tool => /^(?:bash|shell|read)$/i.test(tool.function.name)));
		assert.match(sent(3), /"role":"tool"/);
		assert.deepEqual(graphStore.readNodes().map(({ statement, provenance }) => ({ statement, provenance })), [
			{ statement, provenance: [{ chatId: id, messageId: teacherId }] },
		]);
		assert.equal(graphStore.readCoverage().filter(entry => entry.chatId === id).length, 1);
		const log = chatStore.getChat(id)?.extractions;
		assert.equal(log?.length, 1);
		assert.equal(log?.[0]?.stages.extractor.model, "classroom:tutor");
		assert.equal(log?.[0]?.stages.extractor.steps.length, 2);
		assert.equal(log?.[0]?.stages.auditor.model, "classroom:tutor");
		assert.equal(log?.[0]?.stages.auditor.steps.length, 2);
		const repeated = await start(id);
		assert.equal(repeated.status, 200);
		assert.deepEqual(await repeated.json(), { started: false });
		assert.equal(requests.length, 4);
	});

	await t.test("missing stages or disabled DSH are refused before inference or graph writes", async () => {
		const id = course();
		settingsStore.writeSettings({ version: 1 });
		const unset = await start(id);
		assert.equal(unset.status, 503);
		assert.equal((await unset.json()).code, "models_not_configured");
		settingsStore.writeSettings({
			version: 1, models,
			agent: { models: { auditor: { model: { provider: "classroom", id: "missing-auditor" } } } },
		});
		const missingAuditor = await start(id);
		assert.equal(missingAuditor.status, 503, "the auditor also preflights before the extractor runs");
		assert.equal((await missingAuditor.json()).code, "model_unavailable");
		assert.equal(requests.length, 4);
		settingsStore.writeSettings({ version: 1, models });
		delete process.env.LH_DSH_RUNTIME_DIR;
		try {
			const unavailable = await start(id);
			assert.equal(unavailable.status, 503);
			assert.equal((await unavailable.json()).code, "model_unavailable");
			assert.equal(sessionCoverage(id)?.running, false);
			assert.equal(sessionCoverage(id)?.uncoveredCount, 1);
			assert.equal(chatStore.getChat(id)?.extractions?.length ?? 0, 0);
			assert.equal(requests.length, 4);
		} finally {
			process.env.LH_DSH_RUNTIME_DIR = runtime;
		}
	});

	await t.test("cancels the active DSH audit after a valid extraction without a graph checkpoint", async () => {
		const id = course();
		const { done } = await admit(id);
		await held.promise;
		assert.equal(requests.length, 6);
		assert.equal((await start(id)).status, 409);
		const aborted = await abortRoute(request("/api/activity/abort", { kind: "extraction", id }));
		assert.equal(aborted.status, 200);
		assert.equal((await done).nodes, 0);
		assert.equal(requests.length, 6);
		assert.equal(sessionCoverage(id)?.running, false);
		assert.equal(sessionCoverage(id)?.uncoveredCount, 1);
		assert.equal(sessionCoverage(id)?.lastError, null);
		assert.equal(graphStore.readNodes().length, 1);
		const log = chatStore.getChat(id)?.extractions;
		assert.equal(log?.length, 1);
		assert.equal(log?.[0]?.stats, undefined);
		assert.equal(log?.[0]?.stages.extractor.steps.length, 1);
	});
});
