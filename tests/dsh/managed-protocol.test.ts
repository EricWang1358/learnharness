import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import type { PluginManagedAgentRun } from "../../src/core/plugin-agents.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

test("H54g: cancellation during tool-start persistence prevents plugin side effects", { timeout: 30_000 }, async t => {
	const classroom = startClassroom({
		node: process.execPath,
		entry: resolve(import.meta.dirname, "managed-protocol.fixture.mjs"),
		cwd: import.meta.dirname,
		env: { ...process.env, LH_DSH_DEBUG: undefined },
	});
	t.after(() => classroom.close());
	const toolStarted = Promise.withResolvers<void>();
	let sideEffects = 0;
	let run: PluginManagedAgentRun;
	run = classroom.managedAgent({
		instructions: "Fixture",
		model: { provider: "classroom", id: "tutor" },
		messages: [{ role: "user", content: "Run", timestamp: Date.now() }],
	}, [{
		name: "sideEffect",
		description: "Record a side effect",
		parameters: Type.Object({}),
		async execute() {
			sideEffects++;
			return { content: [{ type: "text", text: "unexpected" }], details: null };
		},
	}], {
		onAssistant() { /* The fixture commits the assistant message. */ },
		onToolStart() {
			run.abort();
			toolStarted.resolve();
		},
		onToolResult() { /* Side effects would be reported here. */ },
	});
	await toolStarted.promise;
	await assert.rejects(run.completion, /cancelled or disabled/i);
	await delay(50);
	assert.equal(sideEffects, 0);
});
