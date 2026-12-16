import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import type { JobRecord, SteerMessage } from "../../src/core/contracts.ts";
import type { ChatStore, JobStore } from "../../src/core/ports.ts";
import { fireJobAbort } from "../../src/agent/subagents/aborts.ts";
import { createJobRunner } from "../../src/agent/subagents/runner.ts";
import { headlessOverride } from "../../src/agent/subagents/headless.ts";
import { runSubmitAgent } from "../../src/agent/subagents/submit-agent.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { tutorFixture } from "./upstream.ts";

function setupJob(job: JobRecord) {
	const jobs = new Map<string, JobRecord>([[job.id, job]]);
	const activities: string[] = [];
	const jobStore = {
		createJob() { throw new Error("not used"); },
		getJob: (id: string) => jobs.get(id) ?? null,
		updateJob(id: string, patch: Partial<JobRecord>) {
			const current = jobs.get(id);
			if (!current) return null;
			const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
			jobs.set(id, next);
			if (patch.activity) activities.push(patch.activity);
			return next;
		},
		listJobs: () => [...jobs.values()],
		findJobByToolCallId: () => null,
		deleteJobsForChat: () => 0,
	} satisfies JobStore;
	const chatStore = {
		getChat: (id: string) => id === job.chatId
			? { id, title: "DSH course", messages: [{ id: "u1", role: "user", content: "Start", timestamp: 1, dshInput: true }] }
			: null,
	} as unknown as ChatStore;
	return { jobs, activities, jobStore, chatStore };
}

function job(id: string, input: unknown, kind: JobRecord["kind"] = "research"): JobRecord {
	const now = new Date().toISOString();
	return {
		id, kind, chatId: "chat_dsh", toolCallId: `call-${id}`, input,
		status: "running", activity: "starting", createdAt: now, updatedAt: now,
	};
}

test("H54h: research jobs on DSH-owned courses run through DSH without a Pi engine", { timeout: 60_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => attempt === 1
		? { name: "web_search", input: { query: "graph rendering" } }
		: "## Summary\nGraph rendering works.\n\n## Findings\n1. **Works** — verified.\n\n## Sources\n- [Docs](https://example.test/docs)",
	() => classroom?.close());
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	t.after(() => classroom!.close());
	const input = { question: "How does graph rendering work?", context: "lesson context" };
	const target = job("job_research", input);
	const { jobs, activities, jobStore, chatStore } = setupJob(target);
	const delivered: SteerMessage[] = [];
	const searches: string[] = [];
	let engineCalls = 0;
	const runner = createJobRunner({
		chatStore, jobStore,
		deliver: async steer => { delivered.push(steer); },
		managedFor: async (chatId, role) => {
			assert.equal(chatId, "chat_dsh");
			assert.equal(role, "researcher");
			return {
				model: { provider: "classroom", id: "tutor" },
				runner: {
					start: (request, tools, observer) =>
						classroom!.managedAgent({ ...request, isolated: true }, tools, observer),
				},
			};
		},
		engineFor: () => { engineCalls++; throw new Error("Unexpected Pi engine"); },
		searchProvider: () => ({
			id: "tavily",
			search: async query => {
				searches.push(query);
				return [{ title: "Docs", url: "https://example.test/docs", snippet: "Graph rendering works." }];
			},
		}),
	});
	await runner.runJob(target.id, input);
	assert.equal(engineCalls, 0, "DSH-owned jobs must not request a legacy engine");
	assert.deepEqual(searches, ["graph rendering"]);
	assert.equal(requests.length, 2);
	assert.match(JSON.stringify(requests[0]!.messages), /research specialist/);
	const tools = requests[0]!.tools.map(tool => tool.function.name);
	assert.ok(tools.includes("web_search") && tools.includes("web_fetch"));
	assert.ok(!tools.includes("read") && !tools.includes("bash") && !tools.includes("shell"));
	assert.match(JSON.stringify(requests[1]!.messages), /Graph rendering works/);
	const done = jobs.get(target.id)!;
	assert.equal(done.status, "done");
	assert.equal(done.activity, "finished");
	assert.deepEqual((done.result as { sources: unknown }).sources, [
		{ title: "Docs", url: "https://example.test/docs" },
	]);
	assert.equal(done.usage?.model, "classroom:tutor");
	assert.equal(done.usage?.steps, 2);
	assert.equal(done.usage?.outputTokens, 18);
	assert.ok(activities.includes("researching") && activities.includes('web_search: "graph rendering"'));
	assert.equal(delivered.length, 1);
	assert.equal((delivered[0]!.details as { jobId: string }).jobId, target.id);
	assert.match(delivered[0]!.content, /Graph rendering works/);
});

test("H54h: aborting a DSH research job stops the managed run without delivering a result", { timeout: 60_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => attempt === 1
		? { name: "web_search", input: { query: "slow" } }
		: undefined, () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	t.after(() => classroom!.close());
	const input = { question: "Wait forever" };
	const target = job("job_abort", input);
	const { jobs, jobStore, chatStore } = setupJob(target);
	const delivered: SteerMessage[] = [];
	let engineCalls = 0;
	const runner = createJobRunner({
		chatStore, jobStore,
		deliver: async steer => { delivered.push(steer); },
		managedFor: async () => ({
			model: { provider: "classroom", id: "tutor" },
			runner: {
				start: (request, tools, observer) =>
					classroom!.managedAgent({ ...request, isolated: true }, tools, observer),
			},
		}),
		engineFor: () => { engineCalls++; throw new Error("Unexpected Pi engine"); },
		searchProvider: () => ({ id: "tavily", search: async () => [] }),
	});
	const running = runner.runJob(target.id, input);
	for (let i = 0; i < 240 && requests.length < 2; i++) await delay(50);
	assert.equal(requests.length, 2, "the second model request is in flight");
	jobStore.updateJob(target.id, {
		status: "error", error: "Aborted by learner", activity: "aborted",
		delivery: { kind: "abort", status: "pending" },
	});
	assert.equal(fireJobAbort(target.id), true);
	await Promise.race([
		running,
		delay(5000).then(() => { throw new Error("abort did not settle the job"); }),
	]);
	const stopped = jobs.get(target.id)!;
	assert.equal(engineCalls, 0);
	assert.equal(stopped.status, "error");
	assert.equal(stopped.error, "Aborted by learner");
	assert.equal(stopped.result, undefined);
	assert.equal(stopped.usage?.steps, 1);
	assert.equal(delivered.length, 0);
	assert.equal(requests.length, 2, "no model request follows the abort");
});

test("H54h: demo jobs on DSH-owned courses run their tools through DSH", { timeout: 60_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const html = "<!doctype html><html><body><button id=\"go\">Go</button></body></html>";
	const { home, env, requests } = await tutorFixture(t, attempt =>
		attempt === 1 ? { calls: [{ name: "write_demo", input: { html } }] }
			: attempt === 2 ? { name: "run_demo", input: {} }
				: "Notes for the teacher.", () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	t.after(() => classroom!.close());
	const runs: string[] = [];
	headlessOverride.current = {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async source => {
			runs.push(source);
			return { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true };
		},
		renderSvg: async () => { throw new Error("not used"); },
		renderPdfPages: async () => { throw new Error("not used"); },
	};
	t.after(() => { headlessOverride.current = undefined; });
	const input = { title: "Demo", brief: "Build a button." };
	const target = job("job_demo", input, "demo");
	const { jobs, activities, jobStore, chatStore } = setupJob(target);
	const delivered: SteerMessage[] = [];
	let engineCalls = 0;
	const runner = createJobRunner({
		chatStore, jobStore,
		deliver: async steer => { delivered.push(steer); },
		managedFor: async (chatId, role) => {
			assert.equal(chatId, "chat_dsh");
			assert.equal(role, "demoBuilder");
			return {
				model: { provider: "classroom", id: "tutor" },
				runner: {
					start: (request, tools, observer) =>
						classroom!.managedAgent({ ...request, isolated: true }, tools, observer),
				},
			};
		},
		engineFor: () => { engineCalls++; throw new Error("Unexpected Pi engine"); },
	});
	await runner.runJob(target.id, input);
	assert.equal(engineCalls, 0);
	assert.equal(requests.length, 3);
	const tools = requests[0]!.tools.map(tool => tool.function.name);
	assert.deepEqual([...tools].sort(), ["run_demo", "write_demo"]);
	assert.match(JSON.stringify(requests[1]!.messages), /Now call run_demo/);
	assert.match(JSON.stringify(requests[2]!.messages), /PASSED: no console errors/);
	assert.deepEqual(runs, [html]);
	const done = jobs.get(target.id)!;
	assert.equal(done.status, "done");
	assert.equal((done.result as { html: string }).html, html);
	assert.equal((done.result as { notes: string }).notes, "Notes for the teacher.");
	assert.equal(done.usage?.steps, 3);
	assert.ok(activities.includes("run_demo: clean"));
	assert.equal(delivered.length, 1);
});

test("H54h: unmigrated DSH background kinds refuse instead of falling back to Pi", async () => {
	const input = { brief: "Draw a triangle." };
	const target = job("job_visual", input, "visual");
	const { jobs, jobStore, chatStore } = setupJob(target);
	const delivered: SteerMessage[] = [];
	let engineCalls = 0;
	const runner = createJobRunner({
		chatStore, jobStore,
		deliver: async steer => { delivered.push(steer); },
		managedFor: async () => ({
			model: { provider: "classroom", id: "tutor" },
			runner: { start() { throw new Error("must not start"); } },
		}),
		engineFor: () => { engineCalls++; throw new Error("Unexpected Pi engine"); },
	});
	await runner.runJob(target.id, input);
	const done = jobs.get(target.id)!;
	assert.equal(engineCalls, 0);
	assert.equal(done.status, "error");
	assert.match(done.error ?? "", /DSH-managed visual jobs are not available yet/);
	assert.match((done.result as { notes: string }).notes, /FAILED: DSH-managed visual jobs are not available yet/);
	assert.equal(delivered.length, 1);
});

test("H54h: managed submit agents validate, retry, and stop on the accepted result", { timeout: 60_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => attempt === 1
		? { name: "submit", input: { value: "reject" } }
		: { name: "submit", input: { value: "accepted" } }, () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	t.after(() => classroom!.close());
	const steps: string[] = [];
	const result = await runSubmitAgent({
		role: "extractor", toolName: "submit", toolDescription: "Submit fixture",
		parameters: Type.Object({ value: Type.String() }),
		fill: value => value as { value: string },
		validate: value => value.value === "accepted" ? null : "Correct the result",
		managed: {
			model: { provider: "classroom", id: "tutor" },
			runner: {
				start: (request, tools, observer) =>
					classroom!.managedAgent({ ...request, isolated: true }, tools, observer),
			},
		},
		engine: undefined, signal: undefined, systemPrompt: "Submit instructions", prompt: "Submit the value.",
		onStep: (_usage, _model, step, finishReason, tools) => steps.push(`${step}:${finishReason}:${tools}`),
		neverSubmitted: "Missing submission",
	});
	assert.deepEqual(result, { value: "accepted" });
	assert.equal(requests.length, 2, "acceptance ends the turn without another model request");
	assert.deepEqual(requests[0]!.tools.map(tool => tool.function.name), ["submit"]);
	assert.deepEqual(steps, ["1:toolUse:submit", "2:toolUse:submit"]);
	assert.match(JSON.stringify(requests[1]!.messages), /Correct the result/);
});
