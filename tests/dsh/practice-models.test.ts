import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createFauxCore, createProvider, type StreamFunction } from "@earendil-works/pi-ai";
import type { TurnInput } from "../../src/core/input-events.ts";
import type { ModelsSettings } from "../../src/core/settings.ts";
import { tutorFixture } from "./upstream.ts";

const ember = { provider: "openrouter", id: "meta/muse-ember-1.1:free" };
const flash = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
const vision = { model: flash, thinkingLevel: "low" } as const;
const secondary = {
	cheap: { model: ember, thinkingLevel: "high" },
	vision,
} satisfies ModelsSettings;
const models = {
	...secondary,
	strong: { model: ember, thinkingLevel: "max" },
} satisfies ModelsSettings;
const image = {
	type: "image", mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
} as const;
const pose = {
	name: "problem",
	input: { mode: "recall", statement: "What is 1 + 0?", modelSolution: "Adding zero gives 1." },
};
const imageWork = "I drew one dot and added none.";

test("private practice pins the exact DSH model and refuses unsupported images before writes", { timeout: 65_000 }, async t => {
	let shutdown: (() => Promise<void>) | undefined;
	const { home, requests, endpoint, auth } = await tutorFixture(t, index => {
		if (index === 1) return pose;
		return index === 3 ? "I can see your single dot." : "Arithmetic response.";
	}, () => shutdown?.());
	assert.match(endpoint, /^http:\/\/127\.0\.0\.1:[0-9]+\/v1$/);
	const data = process.env.LH_DATA_DIR = join(home, "app");
	const directory = process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	const authFile = process.env.LH_AUTH_FILE = join(home, "auth.json");
	process.env.LH_TAURI_SERVICE_BRIDGE = "1";
	process.env.LH_DESKTOP_SERVER = "1";
	process.env.LH_DESKTOP_API_SECRET = "a".repeat(64);
	process.env.DSH_TELEMETRY_DISABLED = "1";
	delete process.env.OPENROUTER_API_KEY;
	delete process.env.OPENCODE_API_KEY;
	await writeFile(authFile, "{}");
	const providerHome = join(data, "dsh", "home");
	const webProfile = join(providerHome, "profiles", "web");
	await mkdir(webProfile, { recursive: true });
	// Verify both official shapes: the Models-service dictionary and the
	// installed explicit provider row. Both endpoints are local fixtures.
	await writeFile(join(webProfile, "cordis.patch.yml"), `
- id: llm-pi-ai
  config:
    providers:
      openrouter:
        apiKeyEnv: OPENROUTER_API_KEY
        baseURL: ${endpoint}
        retryPolicy: { mode: normal, maxRetries: 0 }
`);
	const goPatch = (textOnly = false) => `
- insert:
    - id: llm-pi-ai-opencode-go
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: opencode-go
        apiKeyEnv: OPENCODE_API_KEY
        baseURL: ${endpoint}
        retryPolicy: { mode: normal, maxRetries: 0 }
${textOnly ? "        modelOverrides:\n          deepseek-v4.1-flash:\n            input: [text]\n" : ""}`;
	await writeFile(join(providerHome, "cordis.patch.yml"), goPatch());
	await writeFile(join(providerHome, ".credentials.yaml"), "version: 1\nrefs:\n  OPENROUTER_API_KEY: fixture-router\n  OPENCODE_API_KEY: fixture-go\n", { mode: 0o600 });

	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: subscribe } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { piModels } = await import("../../src/agent/models.ts");
	const { activeProblemOccurrenceOf, practiceSubmissionOf } = await import("../../src/core/native-messages.ts");
	const { assertPracticeImageInput, createPracticeLane, practicePrompt, validatePracticeInput } = await import("../../src/server/dsh-practice.ts");
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");

	let piAttempts = 0;
	const neverPi: StreamFunction = () => { piAttempts++; throw new Error("Practice must not call Pi"); };
	for (const pin of [ember, flash]) {
		piModels().setProvider(createProvider({
			id: pin.provider, models: [{ ...createFauxCore({}).getModel(), ...pin }],
			auth: { apiKey: { name: "offline defense fixture", resolve: async () => ({ auth: {} }) } },
			api: { stream: neverPi, streamSimple: neverPi },
		}));
	}
	t.after(() => { for (const pin of [ember, flash]) piModels().deleteProvider(pin.provider); });
	settingsStore.writeSettings({ version: 1, models });

	const request = (path: string, body?: unknown) => new Request("http://localhost" + path, body === undefined ? undefined : {
		method: "POST", body: JSON.stringify(body),
	});
	const record = (id: string) => chatStore.getChat(id)!;
	const bytes = (id: string) => readFile(join(data, "chats", id + ".json"));
	const post = (chatId: string, input: TurnInput) => send(request("/api/chat", { chatId, input }));
	async function newPractice() {
		const response = await create(request("/api/chats", { kind: "practice", title: "Arithmetic" }));
		assert.equal(response.status, 200);
		return (await response.json() as { id: string }).id;
	}
	async function turn(id: string, input: TurnInput) {
		const ack = await post(id, input);
		assert.equal(ack.status, 200, await ack.text());
		const path = `/api/chats/${id}/stream`;
		const events = await (await subscribe(request(path), { params: Promise.resolve({ id }) })).text();
		assert.doesNotMatch(events, /"type":"error"/);
		return events;
	}
	const wireModel = (index: number) => {
		const sent = requests[index];
		return [auth[index], sent?.model, sent?.reasoning?.effort ?? sent?.reasoning_effort];
	};
	const pin = await newPractice();
	let visualSubmission: Extract<TurnInput, { type: "thinking" }>;
	await t.test("strong uses its own effort; high works only when chosen as the conversation model", async () => {
		const first = await turn(pin, { type: "text", text: "Start elementary arithmetic." });
		assert.match(first, /"type":"tool_execution_end".*"toolName":"problem"/);
		assert.deepEqual(wireModel(0), ["router", ember.id, "max"]);
		const high = await newPractice();
		chatStore.saveSettings(high, secondary.cheap);
		await turn(high, { type: "next" });
		assert.deepEqual(wireModel(1), ["router", ember.id, "high"]);
		assert.equal(piAttempts, 0);
	});

	await t.test("an explicit OpenCode Go selection sends the exact bound thinking image as WebP", async () => {
		chatStore.saveSettings(pin, vision);
		const occurrence = activeProblemOccurrenceOf(record(pin).messages);
		assert.ok(occurrence);
		visualSubmission = { type: "thinking", text: imageWork, images: [image], problemCallId: occurrence.toolCallId, occurrence };
		await turn(pin, visualSubmission);
		assert.deepEqual(wireModel(2), ["go", flash.id, "low"]);
		const imageBlock = requests[2]?.messages.find(message => JSON.stringify(message).includes('"image_url"'));
		assert.ok(imageBlock, "the provider must receive a real image block");
		const wire = JSON.stringify(imageBlock);
		assert.match(wire, /I drew one dot and added none/);
		const encoded = /data:image\/webp;base64,([A-Za-z0-9+/=]+)/.exec(wire)?.[1];
		assert.ok(encoded);
		const normalized = Buffer.from(encoded, "base64");
		assert.equal(normalized.toString("ascii", 0, 4), "RIFF");
		assert.equal(normalized.readUInt32LE(4) + 8, normalized.length);
		assert.equal(normalized.toString("ascii", 8, 12), "WEBP");
		assert.equal(activeProblemOccurrenceOf(record(pin).messages)?.toolCallId, occurrence.toolCallId);
		assert.equal(piAttempts, 0);

		// A manual review references saved work. No second identical picture
		// on disk or wire after feedback, but restore the input on interruption.
		const original = record(pin);
		const saved = practiceSubmissionOf(original.messages, occurrence)!;
		const resume = { type: "resume-grading", occurrence, afterId: saved.afterId } as const;
		const marker = { ...validatePracticeInput(original, resume)[0]!, dshInput: true as const };
		assert.equal(practicePrompt(original, resume, marker).images, undefined);
		assert.doesNotMatch(JSON.stringify(marker), /"images"/);
		const interrupted = { ...original, messages: original.messages.slice(0, original.messages.indexOf(saved.answer) + 1) };
		assert.deepEqual(practicePrompt(interrupted, resume, marker).images, [image]);
	});

	await t.test("missing and unknown conversation choices never adopt an available cheap or vision role", async () => {
		settingsStore.writeSettings({ version: 1, models: secondary });
		try {
			const missing = await newPractice();
			const before = await bytes(missing);
			const response = await post(missing, { type: "text", text: "Missing strong slot" });
			assert.equal(response.status, 503);
			assert.deepEqual((await response.json() as { missing?: unknown }).missing, ["strong"]);
			assert.deepEqual(await bytes(missing), before);
		} finally { settingsStore.writeSettings({ version: 1, models }); }

		for (const unresolved of [{ ...flash, id: "unlisted-model-fixture" }, { ...flash, provider: "unconfigured-route-fixture" }]) {
			const id = await newPractice();
			chatStore.saveSettings(id, { model: unresolved, thinkingLevel: "low" });
			const before = await bytes(id);
			assert.equal((await post(id, { type: "text", text: "Unresolved precise route", images: [image] })).status, 503);
			assert.equal(isTurnRunning(id), false);
			assert.deepEqual(await bytes(id), before);
		}
		assert.equal(requests.length, 3);
		assert.equal(piAttempts, 0);
	});

	await t.test("removing the exact selected model's images refuses both original input shapes without writing", async () => {
		await shutdownDshRuntime();
		await writeFile(join(providerHome, "cordis.patch.yml"), goPatch(true));
		const before = await bytes(pin);
		assert.ok(visualSubmission, "the existing thinking dock remains active");
		const photo: TurnInput = { type: "text", text: "A new image submission.", images: [image] };
		const occurrence = visualSubmission.occurrence!;
		const resume = { type: "resume-grading", occurrence, afterId: practiceSubmissionOf(record(pin).messages, occurrence)!.afterId } as const;
		for (const input of [visualSubmission, photo, resume]) {
			const refused = await post(pin, input);
			assert.equal(refused.status, 400);
			assert.match((await refused.json() as { error: string }).error, /does not support images/);
			assert.equal(isTurnRunning(pin), false);
			assert.deepEqual(await bytes(pin), before);
			assert.equal(requests.length, 3, "no omission-only or fallback request");
			assert.equal(piAttempts, 0);
		}
		assert.throws(() => assertPracticeImageInput(visualSubmission, "unknown"), /could not be verified/);
		assert.throws(() => assertPracticeImageInput(visualSubmission, undefined), /could not be verified/);

		// Its image refusal did not wedge the existing lesson or force a model
		// switch: its original typed thinking can still use the selected route.
		await turn(pin, { ...visualSubmission, text: "Typed answer after the image rejection.", images: undefined });
		assert.deepEqual(wireModel(3), ["go", flash.id, "low"]);
		assert.equal(piAttempts, 0);
	});

	await t.test("an IPC prompt cannot bypass the private host's exact-model image capability check", async () => {
		await shutdownDshRuntime();
		const worker = startClassroom({
			node: process.execPath, entry: join(directory, "worker.ts"), cwd: join(data, "dsh", "practice-workspace"),
			env: {
				DSH_HOME: join(data, "dsh", "practice-home"), LH_DSH_PRIVATE_PRACTICE: "1",
				LH_DSH_PROVIDER_HOME: providerHome, DSH_TELEMETRY_DISABLED: "1", NODE_ENV: "test",
				PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
			},
		});
		try {
			const id = "image-admission-fixture";
			const opened = await worker.open({
				practice: true, sessionId: id, instructions: "Answer arithmetic questions.",
				model: { provider: flash.provider, model: flash.id, reasoningEffort: "low" },
				tools: createPracticeLane(() => []).tools,
			});
			assert.equal(opened.practiceImageInput, "unsupported");
			await assert.rejects(worker.prompt(id, { text: "One dot.", images: [image] }), /selected DSH practice model cannot accept images/);
			assert.equal(requests.length, 4);
			assert.equal(piAttempts, 0);
		} finally { await worker.close(); }
	});

	await t.test("an image refused as the first input leaves no app ownership and the exercise can start later", async () => {
		const id = await newPractice();
		chatStore.saveSettings(id, vision);
		const before = await bytes(id);
		const rejected = await post(id, { type: "text", text: "An unsupported first sketch.", images: [image], requestId: "first-try" });
		assert.equal(rejected.status, 400);
		assert.deepEqual(await bytes(id), before);
		assert.equal(isTurnRunning(id), false);
		assert.equal(requests.length, 4);
		await shutdownDshRuntime();
		await turn(id, { type: "text", text: "Start the same exercise using text.", requestId: "first-try" });
		assert.deepEqual(wireModel(4), ["go", flash.id, "low"]);
		assert.equal(record(id).messages.filter(message => message.dshInput).length, 1);
		assert.equal(piAttempts, 0);
	});
});
