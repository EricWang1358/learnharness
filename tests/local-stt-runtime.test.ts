import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { ChildProcess, ForkOptions } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createLocalTranscriber, createQwenTranscribers, QWEN_IDLE_MS, transcriberEnv } from "../src/server/local-stt/runtime.ts";
import { LOCAL_STT_MAX_BYTES } from "../src/core/local-stt.ts";

class FakeWorker extends EventEmitter {
	killed = false;
	connected = true;
	messages: string[] = [];
	message?: { type: string; id?: number; dir?: string; pcm?: Uint8Array };
	send(message: typeof this.message, done: (error: Error | null) => void) {
		this.message = message;
		if (message) this.messages.push(message.type);
		done(null);
	}
	kill() { this.killed = true; return true; }
	close() { this.emit("exit", null, "SIGKILL"); this.emit("close", null, "SIGKILL"); }
	answer(text: string) { this.emit("message", { id: this.message?.id, text }); }
}

function fixture(overrides: Parameters<typeof createLocalTranscriber>[0] = {}) {
	const children: FakeWorker[] = [];
	const transcriber = createLocalTranscriber({ ...overrides, forkImpl(_path, _args, opts: ForkOptions) {
		assert.equal(opts.serialization, "advanced");
		assert.deepEqual(opts.execArgv, []);
		const child = new FakeWorker();
		children.push(child);
		return child as unknown as ChildProcess;
	} });
	function child(index: number) {
		const item = children[index];
		assert.ok(item, `worker ${index} should exist`);
		return item;
	}
	return { children, child, transcriber, clip: new Uint8Array([0, 1]) };
}

const signal = () => new AbortController().signal;
const { splitAtQuietPoints, qwenWindows, pcm16ToFloat32 } = createRequire(import.meta.url)("../src/server/local-stt/split.cjs") as {
	splitAtQuietPoints: (samples: Float32Array, sampleRate: number, maxSeconds?: number) => [number, number][];
	qwenWindows: (samples: Float32Array, sampleRate: number) => [number, number][];
	pcm16ToFloat32: (pcm: Uint8Array) => Float32Array;
};

test("Qwen separates sustained speech across a pause while retaining brief hesitations and short terms", () => {
	const mixed = new Float32Array(16_380).fill(0.08);
	mixed.fill(0.001, 8_000, 9_280);
	mixed.fill(0, 3_040, 3_980);
	mixed.fill(0, 5_080, 5_520);
	mixed.fill(-0.002, 12_880, 13_100);
	assert.deepEqual(qwenWindows(mixed, 1000), [[0, 8640], [8640, mixed.length]]);
	const terms = new Float32Array(12_000).fill(0.09);
	terms.fill(0, 1_000, 1_600);
	terms.fill(0.001, 9_700, 10_600);
	assert.deepEqual(qwenWindows(terms, 1000), [[0, terms.length]]);
	assert.deepEqual(qwenWindows(new Float32Array(0), 1000), []);
});

test("Qwen windows are contiguous with no tiny trailing clip at 30s or at the 90s limit", () => {
	for (const len of [30_001, 44_721, 60_211, 90_000]) {
		const audio = new Float32Array(len).fill(0.25);
		audio.fill(0, 29_960, 29_980);
		if (len > 41_000) audio.fill(0, 34_240, 35_000);
		let offset = 0;
		for (const [start, end] of qwenWindows(audio, 1000)) {
			assert.equal(start, offset);
			assert.ok(end - start <= 30_000 && end - start >= 1500);
			offset = end;
		}
		assert.equal(offset, len);
	}
});

test("PCM conversion respects little-endian signs and subarray offsets", () => {
	const pcm = new Uint8Array([99, 0, 128, 0, 0, 255, 127, 99]);
	assert.deepEqual([...pcm16ToFloat32(pcm.subarray(1, 7))], [-1, 0, 32767 / 32768]);
});

test("long audio is split into bounded adjacent windows with a cut in the quiet frame", () => {
	const samples = new Float32Array(65 * 1000).fill(1);
	samples.fill(0, 25_000, 25_020);
	const ranges = splitAtQuietPoints(samples, 1000);
	assert.deepEqual(ranges[0], [0, 25_010]);
	let previous = 0;
	for (const [start, end] of ranges) {
		assert.equal(start, previous);
		assert.ok(end - start <= 30_000);
		previous = end;
	}
	assert.equal(previous, samples.length);
});

test("worker gets no provider keys", () => {
	assert.deepEqual(transcriberEnv({ PATH: "path", DEEPGRAM_API_KEY: "secret", LH_AUTH_FILE: "secretpath", ELECTRON_RUN_AS_NODE: "1" }), { PATH: "path", ELECTRON_RUN_AS_NODE: "1" });
});

test("Qwen switches GPU workers only after close, ignores inactive removal and cancels superseded warmups", async () => {
	const children: FakeWorker[] = [];
	const models: string[] = [];
	const tier = createQwenTranscribers({ forkImpl(_path, args) {
		assert.ok(args[0]);
		models.push(args[0]);
		const child = new FakeWorker();
		children.push(child);
		return child as unknown as ChildProcess;
	} });
	const full = tier("qwen3-asr");
	const light = tier("qwen3-asr-q4");
	await full.warmup!("models");
	await light.stop();
	assert.ok(children[0]);
	assert.deepEqual(children[0].messages, ["warmup"]);
	const toLight = light.warmup!("models");
	assert.deepEqual(children[0].messages, ["warmup", "stop"]);
	assert.equal(children.length, 1);
	assert.equal(full.status!(), "idle");
	assert.equal(light.status!(), "loading");
	children[0].close();
	await toLight;
	assert.deepEqual(models, ["qwen3-asr", "qwen3-asr-q4"]);
	assert.ok(children[1]);
	children[1].emit("message", { state: "ready" });
	assert.equal(light.status!(), "ready");
	const obsolete = assert.rejects(full.warmup!("models"), /selection changed/);
	const back = light.warmup!("models");
	children[1].close();
	await Promise.all([obsolete, back]);
	assert.deepEqual(models, ["qwen3-asr", "qwen3-asr-q4", "qwen3-asr-q4"]);
	const stop = light.stop();
	assert.ok(children[2]);
	children[2].close();
	await stop;
});

test("a slow CUDA shutdown cannot start two workers or permanently block switching tiers", async () => {
	const children: FakeWorker[] = [];
	const tier = createQwenTranscribers({ stopTimeoutMs: 15, forkImpl() {
		const child = new FakeWorker();
		children.push(child);
		return child as unknown as ChildProcess;
	} });
	const full = tier("qwen3-asr");
	const light = tier("qwen3-asr-q4");
	await full.warmup!("models");
	await Promise.all([assert.rejects(light.warmup!("models"), { name: "TimeoutError" }), delay(30)]);
	assert.equal(light.status!(), "failed");
	assert.equal(children.length, 1);
	children[0]!.close();
	await light.warmup!("models");
	assert.equal(children.length, 2);
	const stop = light.stop();
	children[1]!.close();
	await stop;
});

test("only Qwen preloads, shares a pending load with a clip and releases after ten idle minutes", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	assert.equal(QWEN_IDLE_MS, 600_000);
	const standard = fixture();
	await standard.transcriber.warmup("other");
	assert.equal(standard.children.length, 0);
	const { transcriber, children, child, clip } = fixture({ qwen: true });
	await Promise.all([transcriber.warmup("gpu"), transcriber.warmup("gpu")]);
	assert.equal(transcriber.status(), "loading");
	const first = transcriber.transcribe("gpu", clip, signal());
	child(0).emit("message", { state: "ready" });
	t.mock.timers.tick(QWEN_IDLE_MS);
	assert.deepEqual(child(0).messages, ["warmup", "transcribe"]);
	child(0).answer("Agent");
	assert.equal(await first, "Agent");
	t.mock.timers.tick(QWEN_IDLE_MS - 1);
	assert.equal(transcriber.status(), "ready");
	await transcriber.warmup("gpu"); // pressing the mic refreshes the deadline
	t.mock.timers.tick(QWEN_IDLE_MS - 1);
	assert.equal(children.length, 1);
	assert.equal(child(0).message?.type, "transcribe");
	t.mock.timers.tick(1);
	assert.equal(child(0).message?.type, "stop");
	assert.equal(child(0).killed, false);
	child(0).close();
	assert.equal(transcriber.status(), "idle");
	await transcriber.warmup("gpu");
	assert.equal(children.length, 2);
	const stop = transcriber.stop();
	assert.equal(child(1).message?.type, "stop");
	child(1).close();
	await stop;
	assert.equal(transcriber.status(), "idle");
});

test("disabling Qwen during startup fences delayed load callbacks and pending warmups", async () => {
	const { transcriber, child, children } = fixture({ qwen: true });
	await transcriber.warmup("gpu");
	const stop = transcriber.stop();
	const pending = transcriber.warmup("gpu");
	child(0).emit("message", { state: "ready" });
	const off = transcriber.stop();
	child(0).close();
	await Promise.all([stop, pending, off]);
	assert.equal(transcriber.status(), "idle");
	assert.equal(children.length, 1);
	assert.deepEqual(child(0).messages, ["warmup", "stop"]);
});

test("idle worker shutdown fences the next request until close; old child cannot reject new request", async () => {
	const { children, child, transcriber, clip } = fixture({ idleMs: 1 });
	const first = transcriber.transcribe("model", clip, signal());
	child(0).answer("first");
	assert.equal(await first, "first");
	await delay(10);
	assert.ok(child(0).killed);
	const next = transcriber.transcribe("model", clip, signal());
	assert.equal(children.length, 1);
	child(0).close();
	await delay(0);
	assert.equal(children.length, 2);
	child(0).emit("error", new Error("late callback"));
	child(0).answer("old");
	child(1).answer("next");
	assert.equal(await next, "next");
	const stop = transcriber.stop();
	child(1).close();
	await stop;
});

test("cancel kills only its child; next clip waits for exit, with bounded admission", async () => {
	const { transcriber, children, child, clip } = fixture();
	const abort = new AbortController();
	const first = transcriber.transcribe("model", clip, abort.signal);
	await assert.rejects(transcriber.transcribe("model", clip, signal()), /busy/);
	abort.abort();
	await assert.rejects(first, /cancelled/);
	assert.equal(child(0).killed, true);
	const next = transcriber.transcribe("model", clip, signal());
	assert.equal(children.length, 1);
	child(0).close();
	await delay(0);
	child(1).answer("new");
	assert.equal(await next, "new");
	const stop = transcriber.stop();
	child(1).close();
	await stop;
});

test("timeout bounds a hung worker and removal waits for confirmed death", async () => {
	const { transcriber, child, clip } = fixture({ timeoutMs: 5 });
	const hold = setTimeout(() => {}, 1_000);
	try {
		await assert.rejects(transcriber.transcribe("model", clip, signal()), /timed out/);
		assert.equal(child(0).killed, true);
		let removed = false;
		const stop = transcriber.stop().then(() => { removed = true; });
		await delay(10);
		assert.equal(removed, false);
		await assert.rejects(transcriber.transcribe("model", clip, signal()), /busy/);
		child(0).close();
		await stop;
		assert.equal(removed, true);
	} finally { clearTimeout(hold); }
});

test("spawn failure without exit still releases worker on close", async () => {
	const { transcriber, child, clip } = fixture();
	const first = transcriber.transcribe("model", clip, signal());
	child(0).emit("error", new Error("spawn failed"));
	child(0).emit("close", -1, null);
	await assert.rejects(first, /stopped unexpectedly/);
	const next = transcriber.transcribe("model", clip, signal());
	child(1).answer("success");
	assert.equal(await next, "success");
	const stop = transcriber.stop();
	child(1).close();
	await stop;
});

test("invalid audio never spawns and silence succeeds through real child without a native model", async () => {
	const { transcriber, children } = fixture();
	await assert.rejects(transcriber.transcribe("model", new Uint8Array(1), signal()), /size/);
	await assert.rejects(transcriber.transcribe("model", new Uint8Array(LOCAL_STT_MAX_BYTES + 2), signal()), /size/);
	assert.equal(children.length, 0);
	const real = createLocalTranscriber();
	try { assert.equal(await real.transcribe("not-a-model", new Uint8Array(32_000), signal()), ""); }
	finally { await real.stop(); }
});
