import assert from "node:assert/strict";
import type { PluginAgentService, PluginAgentSnapshot } from "../../src/core/plugin-agents.ts";
import { join, resolve } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { createPluginInference } from "../../src/server/plugin-inference.ts";
import { createPluginAgentService } from "../../src/agent/plugin-agents.ts";
import { createPluginWorkerService } from "../../src/agent/plugin-workers.ts";
import { createPluginTaskRecordStore } from "../../src/store/plugin-task-records.ts";
import { createPluginAgentRecordStore } from "../../src/store/plugin-agent-records.ts";
import { tutorFixture } from "./upstream.ts";

test("H53: plugin inference keeps raw model blocks and cancellation on the DSH route", {
	timeout: 60_000,
}, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const held = Promise.withResolvers<void>();
	let legacyCalls = 0;
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { text: "Plugin reply", calls: [{ name: "plugin_tool", input: { task: "one" } }] };
		if (attempt === 2) return "Queued text";
		if (attempt === 3) return "Read result";
		held.resolve();
		return undefined;
	}, () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath,
		entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"),
		cwd: home,
		env,
	});
	try {
		assert.ok((await classroom.catalog()).some(route => route.provider === "classroom" && route.id === "tutor"));
		const adapter = createPluginInference(
			{ signal: new AbortController().signal, dataDirectory: resolve(home, "plugin-data") },
			{
				catalog: async () => ({
					models: [{
						provider: "classroom", id: "tutor", name: "Tutor", reasoning: false, input: ["text"],
						supportedLevels: ["off"], cost: null, contextWindow: null, maxTokens: null,
					}],
					defaults: null,
					rolePins: {} as never,
					slots: {} as never,
					providers: [{ id: "classroom", envVar: "", keyPresent: true }],
				}),
				providerKeyPresent: () => true,
				engineForSpec: () => { legacyCalls++; throw new Error("Legacy plugin engine must not run"); },
				stream: async (model, context, options, signal) => classroom!.pluginStream({
					provider: model.provider,
					model: model.id,
					systemPrompt: context.systemPrompt,
					messages: context.messages,
					tools: context.tools?.map(({ name, description, parameters }) => ({
						name,
						description,
						parameters: parameters as Record<string, unknown>,
					})),
					options: {
						...(options.temperature === undefined ? {} : { temperature: options.temperature }),
						...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
					},
				}, signal),
			},
		);
		const request = {
			model: { provider: "classroom" as const, id: "tutor" },
			purpose: "background" as const,
			context: { systemPrompt: "Return a compact plugin answer.", messages: [{ role: "user" as const, content: "Explain one step", timestamp: 1 }] },
		};
		const final = await adapter.inference.complete(request);
		assert.equal(final.stopReason, "toolUse");
		assert.deepEqual(final.content.map(block => block.type), ["text", "toolCall"]);
		const call = final.content.at(-1);
		assert.ok(call?.type === "toolCall");
		assert.deepEqual(call.arguments, { task: "one" });

		const delayed = classroom.pluginStream({
			provider: "classroom", model: "tutor", messages: request.context.messages, options: {},
		}, new AbortController().signal)[Symbol.asyncIterator]();
		assert.equal((await delayed.next()).value?.type, "start");
		await classroom.catalog();
		const events = [];
		for (;;) {
			const next = await delayed.next();
			if (next.done) break;
			events.push(next.value.type);
		}
		assert.deepEqual(events, ["text_start", "text_delta", "text_end", "done"]);

		const continuation = classroom.pluginStream({
			provider: "classroom", model: "tutor", reasoningEffort: "off", options: {},
			messages: [...request.context.messages, final, {
				role: "toolResult", toolName: call.name, toolCallId: call.id, content: [{ type: "text", text: "Tool reply" }],
				isError: false, timestamp: Date.now(),
			}],
		}, new AbortController().signal);
		const continued = await Array.fromAsync(continuation);
		assert.equal(continued.at(-1)?.type, "done");
		const wire = requests[2]!.messages as { role: string; tool_call_id?: string }[];
		assert.equal(wire.find(item => item.role === "tool")?.tool_call_id, call.id);
		assert.equal(legacyCalls, 0);
		assert.match(JSON.stringify(requests[0]!.messages), /Return a compact plugin answer/);
		const controller = new AbortController();
		const stream = adapter.inference.stream({ ...request, signal: controller.signal })[Symbol.asyncIterator]();
		let cancelled = false;
		for (;;) {
			const next = await stream.next();
			if (next.done) break;
			const event = next.value;
			if (event.type === "start") {
				await held.promise;
				controller.abort();
			}
			if (event.type === "error") {
				assert.equal(event.reason, "aborted");
				cancelled = true;
				break;
			}
		}
		assert.ok(cancelled);
		const disconnected = classroom.pluginStream({
			provider: "classroom", model: "tutor", messages: request.context.messages, options: {},
		}, new AbortController().signal);
		assert.equal((await disconnected.next()).value?.type, "start");
		const stopped = assert.rejects(disconnected.next(), /disconnected/);
		await classroom.close();
		await stopped;
	} finally {
		await classroom.close();
	}
});

test("H54a: managed plugin agents ask, resume and end through one DSH loop", {
	timeout: 60_000,
}, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) {
			return { calls: [{ name: "ask", input: { prompt: "Need fixture input" }, id: "ask-managed" }] };
		}
		if (attempt === 2) {
			return { calls: [{ name: "publish", input: { body: "fixture body" }, id: "publish-managed" }] };
		}
		return "Unexpected extra step";
	}, () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath,
		entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"),
		cwd: home,
		env,
	});
	const usage: number[] = [];
	let publishes = 0;
	const service = createPluginAgentService({
		store: createPluginAgentRecordStore(join(home, "agents")),
		engineFor: () => { throw new Error("Unexpected Pi engine"); },
		managedRunner: { start: classroom.managedAgent },
		onUsage: (_, tokens) => usage.push(tokens.totalTokens),
	});
	t.after(() => service.dispose());
	const pin = { provider: "classroom", id: "tutor", thinkingLevel: "off" } as const;
	service.register({
		id: "helper", instructions: "Managed DSH fixture", model: pin,
		tools: [
			{ name: "ask", kind: "input", description: "Ask", parameters: Type.Object({ prompt: Type.String() }) },
			{ name: "publish", endRun: true, description: "Publish", parameters: Type.Object({ body: Type.String() }),
				execute: async (_id, args) => {
					publishes++;
					assert.deepEqual(args, { body: "fixture body" });
					return { content: [{ type: "text", text: "published" }], details: { ok: true } };
				} },
		],
	});
	const { id } = service.create("helper");
	await service.send(id, "Managed DSH task", { requestId: "send", purpose: "background" });

	const waiting = await waitFor(service, id, "waiting");
	assert.equal(waiting.pending[0]?.toolName, "ask");
	assert.equal(service.get(id).messages.filter(message => message.role === "toolResult").length, 0);
	await service.answer(id, waiting.pending[0]!.toolCallId, "answer", { requestId: "answer" });
	await service.answer(id, waiting.pending[0]!.toolCallId, "answer", { requestId: "answer" });
	const final = await waitFor(service, id, "idle");
	const results = final.messages.filter(message => message.role === "toolResult");
	assert.deepEqual(results.map(result => [result.toolName, result.isError, result.details]), [
		["ask", false, "answer"], ["publish", false, { ok: true }],
	]);
	assert.equal(publishes, 1);
	assert.equal(requests.length, 2);
	assert.match(JSON.stringify(requests[1]?.messages), /answer/);
	assert.ok(requests[0]?.tools.some(tool => tool.function.name === "ask"));
	assert.deepEqual(usage, [82]);
	await service.send(id, "Second explicit task", { requestId: "second" });
	await waitFor(service, id, "idle");
	assert.equal(requests.length, 3);
	const history = JSON.stringify(requests[2]!.messages);
	assert.match(history, /Managed DSH task/);
	assert.match(history, /Second explicit task/);
	assert.match(history, /published/);
	assert.doesNotMatch(history, /"ok":true/);
	assert.equal(publishes, 1);
	await classroom.close();
});

async function waitFor(service: PluginAgentService, id: string, status: PluginAgentSnapshot["status"]) {
	const ready = Promise.withResolvers<PluginAgentSnapshot>();
	const off = service.subscribe(id, snapshot => {
		if (snapshot.status === status) ready.resolve(snapshot);
		else if (snapshot.status === "error") ready.reject(new Error(snapshot.error));
	});
	try {
		return await ready.promise;
	} finally {
		off();
	}
}

test("H54b–c: recover pending inputs, stop at maxTurns and reject late writes after abort or disconnect", {
	timeout: 90_000,
}, async t => {
	let host: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { name: "ask", input: {} };
		if (attempt === 2) return "Continued";
		return { name: "work", input: {} };
	}, () => host?.close());
	const open = () => startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const store = createPluginAgentRecordStore(join(home, "agents"));
	let work = 0;
	const started = Promise.withResolvers<void>();
	const late = Promise.withResolvers<void>();
	function activate() {
		const service = createPluginAgentService({
			store, managedRunner: { start: host!.managedAgent },
			engineFor: () => { throw new Error("Unexpected Pi engine"); },
		});
		service.register({
			id: "helper", model: { provider: "classroom", id: "tutor" }, instructions: "Test recovery", maxTurns: 1,
			tools: [
				{ name: "ask", description: "Ask", kind: "input", parameters: Type.Object({}) },
				{ name: "work", description: "Work", parameters: Type.Object({}), async execute() {
					if (++work === 2) {
						started.resolve();
						await late.promise;
					}
					return { content: [{ type: "text", text: "done" }], details: true };
				} },
			],
		});
		t.after(() => service.dispose());
		return service;
	}
	host = open();
	const first = activate();
	const { id } = first.create("helper");
	await first.send(id, "Initial task", { requestId: "send" });
	const waiting = await waitFor(first, id, "waiting");
	await first.dispose();
	await host.close();
	host = open();
	const recovered = activate();
	assert.deepEqual(recovered.get(id).pending, waiting.pending);
	assert.equal(requests.length, 1);
	await recovered.answer(id, waiting.pending[0]!.toolCallId, "persisted answer", { requestId: "answer" });
	await waitFor(recovered, id, "idle");
	assert.equal(requests.length, 2);
	const messages = requests[1]!.messages;
	assert.equal(messages.filter(item => JSON.stringify(item).includes("Initial task")).length, 1);
	assert.equal(messages.filter(item => JSON.stringify(item).includes("persisted answer")).length, 1);
	await recovered.send(id, "One step", { requestId: "limit" });
	await waitFor(recovered, id, "idle");
	assert.equal(requests.length, 3);
	assert.equal(work, 1);
	await recovered.send(id, "Stop", { requestId: "stop" });
	await started.promise;
	recovered.abort(id);
	const interrupted = recovered.get(id);
	assert.equal(interrupted.status, "interrupted");
	late.resolve();
	await host.close();
	assert.deepEqual(recovered.get(id), interrupted);
	await assert.rejects(recovered.run(id, { requestId: "unsafe" }), /Unresolved tool calls/);
	assert.equal(work, 2);
	assert.equal(requests.length, 4);
});

test("H54d: persistent plugin workers validate a corrected result within the DSH loop", { timeout: 60_000 }, async t => {
	let host: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { name: "lookup", input: {} };
		if (attempt === 2 || attempt === 3) return { name: "submit_result", input: { result: attempt === 3 } };
		return { name: "lookup", input: {} };
	}, () => host?.close());
	host = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const usage: number[] = [];
	const workers = createPluginWorkerService({
		store: createPluginTaskRecordStore(join(home, "tasks")),
		managedRunner: { start: host.managedAgent },
		engineFor: () => { throw new Error("Unexpected Pi engine"); },
		onUsage: (_, tokens) => usage.push(tokens.totalTokens),
	});
	t.after(() => workers.dispose());
	let lookups = 0;
	workers.register({
		id: "worker", instructions: "Submit a checked answer", resultSchema: Type.Boolean(),
		validateResult(value) { if (!value) throw new Error("Check the answer again"); },
		tools: () => [{
			name: "lookup", label: "Look up", description: "Find answer", parameters: Type.Object({}),
			async execute() {
				lookups++;
				return { content: [{ type: "text", text: "found" }], details: null };
			},
		}],
	});
	const options = {
		model: { provider: "classroom", id: "tutor" }, input: {}, purpose: "background" as const,
		requestId: "worker-start", prompt: "Find answer", maxTurns: 3,
	};
	const { id } = workers.start("worker", options);
	assert.deepEqual(await workers.wait(id), { id, status: "succeeded", result: true });
	assert.equal(workers.start("worker", options).id, id);
	assert.equal(requests.length, 3);
	assert.equal(lookups, 1);
	assert.match(JSON.stringify(requests[2]!.messages), /Check the answer again/);
	assert.equal(workers.get(id).usage?.calls?.length, 3);
	assert.equal(usage.reduce((total, tokens) => total + tokens, 0), 123);
	const limited = workers.start("worker", { ...options, requestId: "worker-limit", maxTurns: 1 });
	const result = await workers.wait(limited.id);
	assert.ok(result.status === "failed" && result.error.code === "max_turns");
	assert.equal(requests.length, 4);
});

test("H54e: persistence failure blocks side effects and a disconnected tool cannot publish late", { timeout: 60_000 }, async t => {
	let host: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, () => ({ name: "publish", input: {} }), () => host?.close());
	host = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const store = createPluginAgentRecordStore(join(home, "agents"));
	let failWrite = true;
	const service = createPluginAgentService({
		managedRunner: { start: host.managedAgent },
		store: { ...store, save(record) {
			if (failWrite && record.messages.at(-1)?.role === "assistant") throw new Error("Disk full");
			store.save(record);
		} },
		engineFor: () => { throw new Error("Unexpected Pi engine"); },
	});
	t.after(() => service.dispose());
	const started = Promise.withResolvers<AbortSignal>();
	const finish = Promise.withResolvers<void>();
	let publishes = 0;
	service.register({
		id: "writer", model: { provider: "classroom", id: "tutor" }, instructions: "Publish",
		tools: [{ name: "publish", endRun: true, description: "Publish", parameters: Type.Object({}),
			async execute(_id, _args, signal) {
				publishes++;
				started.resolve(signal!);
				await finish.promise;
				return { content: [{ type: "text", text: "late" }], details: null };
			} }],
	});
	const failed = service.create("writer");
	await service.send(failed.id, "Fail", { requestId: "fail" });
	assert.match((await waitFor(service, failed.id, "error")).error!, /Disk full/);
	assert.equal(store.get(failed.id)?.messages.length, 1);
	failWrite = false;
	const active = service.create("writer");
	await service.send(active.id, "Disconnect", { requestId: "close" });
	const signal = await started.promise;
	await host.close();
	const stopped = await waitFor(service, active.id, "error");
	assert.match(stopped.error!, /disconnected/);
	assert.ok(signal.aborted);
	finish.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(service.get(active.id), stopped);
	assert.equal(publishes, 1);
	assert.equal(requests.length, 2);
});
