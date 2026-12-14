import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { createPluginInference } from "../../src/server/plugin-inference.ts";
import { tutorFixture } from "./upstream.ts";

test("H53: plugin inference keeps raw model blocks and cancellation on the DSH route", {
	timeout: 60_000,
}, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const { home, env } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { text: "Plugin reply", calls: [{ name: "plugin_tool", input: { task: "one" } }] };
		if (attempt === 2) return "Cancelled partial";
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
				engineForSpec: () => { throw new Error("Legacy plugin engine must not run"); },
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

		const controller = new AbortController();
		const stream = adapter.inference.stream({ ...request, signal: controller.signal })[Symbol.asyncIterator]();
		let text = "";
		for (;;) {
			const next = await stream.next();
			if (next.done) break;
			const event = next.value;
			if (event.type === "text_delta") {
				text += event.delta;
				controller.abort();
			}
			if (event.type === "error") {
				assert.equal(event.reason, "aborted");
				break;
			}
		}
		assert.match(text, /Cancelled/);
	} finally {
		await classroom.close();
	}
});
