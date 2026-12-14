import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tutorFixture } from "./upstream.ts";

test("H53: plugin inference keeps raw model blocks and cancellation on the DSH route", {
	timeout: 60_000,
}, async t => {
	const { home } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { text: "Plugin reply", calls: [{ name: "plugin_tool", input: { task: "one" } }] };
		if (attempt === 2) return "Cancelled partial";
		return undefined;
	});
	const directory = await mkdtemp(join(tmpdir(), "lh-dsh-plugin-inference-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const previous = {
		LH_DSH_RUNTIME_DIR: process.env.LH_DSH_RUNTIME_DIR,
		LH_DATA_DIR: process.env.LH_DATA_DIR,
		OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
	};
	process.env.LH_DSH_RUNTIME_DIR = join(import.meta.dirname, "../../runtime/dsh");
	process.env.LH_DATA_DIR = join(home, "app");
	process.env.OPENROUTER_API_KEY = "fixture-router";
	t.after(() => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	try {
		const dshHome = join(home, "app/dsh/home");
		await mkdir(dshHome, { recursive: true });
		const patch = await readFile(join(home, "cordis.patch.yml"), "utf8");
		await writeFile(join(dshHome, "cordis.patch.yml"), patch.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
		const { createPluginInference } = await import("../../src/server/plugin-inference.ts");
		const adapter = createPluginInference({ signal: new AbortController().signal, dataDirectory: directory });
		const catalog = await adapter.inference.catalog();
		const route = catalog.models.find(model => model.provider === "openrouter" && model.id === "meta/muse-ember-1.1:free");
		assert.ok(route?.reasoning, "Ember must come from the merged DSH catalog with its reasoning controls");
		const request = {
			model: { provider: "classroom" as const, id: "tutor" },
			purpose: "background" as const,
			context: { systemPrompt: "Return a compact plugin answer.", messages: [{ role: "user" as const, content: "Explain one step", timestamp: 1 }] },
		};
		const final = await adapter.inference.complete(request);
		if (final.stopReason === "error") throw new Error(final.errorMessage);
		assert.equal(final.stopReason, "toolUse");
		assert.deepEqual(final.content.map(block => block.type), ["text", "toolCall"]);
		assert.equal(final.content.at(-1)?.type, "toolCall");
		const call = final.content.at(-1);
		assert.ok(call?.type === "toolCall");
		assert.deepEqual(call.arguments, { task: "one" });
		const usage = JSON.parse((await readFile(join(directory, "usage.jsonl"), "utf8")).trim());
		assert.equal(usage.model.provider, "classroom");
		assert.equal(usage.usage.totalTokens, 41);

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
		const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
		await shutdownDshRuntime();
	}
});
