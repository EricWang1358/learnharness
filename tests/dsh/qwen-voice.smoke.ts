/**
 * Windows x64, NVIDIA CUDA 13, packaged DSH and an existing pinned bundle.
 * Set LH_DSH_SMOKE_SERVER, LH_DSH_SMOKE_ELECTRON and LH_DSH_QWEN_SOURCE.
 * LH_DSH_QWEN_LIGHT_SOURCE optionally supplies the Q4_K weight alone.
 * Optional LH_DSH_QWEN_IDLE=1 runs a real ten-minute idle/reload cycle.
 * Optional LH_DSH_QWEN_UI=1 also checks the settings card in Chrome.
 * node --import tsx --test tests/dsh/qwen-voice.smoke.ts
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { desktopFixture } from "./desktop-fixture.ts";
import { synthesizeWindowsSpeech } from "./speech-fixture.ts";
import { tutorFixture } from "./upstream.ts";

test("packaged Qwen voice installs offline, preloads only by choice, releases and switches safely", {
	timeout: 950_000,
	skip: process.platform !== "win32" || !process.env.LH_DSH_QWEN_SOURCE,
}, async t => {
	const fixture = await tutorFixture(t, () => { throw Error("Unexpected provider request"); });
	const { base, api, send, restart, headers } = await desktopFixture(t, fixture);
	const model = "/api/stt/local/model?engine=qwen3-asr";
	const status = "/api/stt/local?engine=qwen3-asr";
	const selected = { engine: "qwen3-asr", language: "multi" };
	const settings = "/api/settings/dictation";
	const current = async (route = status) => (await api(route)).json();
	const until = async (field: "model" | "runtime", expected: string, route = status) => {
		const start = performance.now();
		for (;;) {
			const data = await current(route);
			if ((field === "model" ? data.model.state : data.runtime) === expected) {
				t.diagnostic(field + " → " + expected + " in " + Math.round(performance.now() - start) + " ms");
				return;
			}
			assert.notEqual(data.runtime, "failed", "Qwen failed to load");
			assert.ok(!data.model.error, data.model.error);
			assert.ok(performance.now() - start < 90_000, "Timeout waiting for " + expected);
			await wait(150);
		}
	};
	const wav = resolve(fixture.home, "test.wav");
	synthesizeWindowsSpeech(wav);
	const pcm = (await readFile(wav)).subarray(44);
	const transcribe = async (audio = pcm, engine = selected.engine) => {
		const config = { ...selected, engine, customBaseUrl: "", customModel: "", groqModel: "whisper-large-v3-turbo" };
		const response = await fetch(base + "/api/stt/transcribe/" + engine, {
			method: "POST", body: audio, headers: { ...headers, "Content-Type": "application/octet-stream",
				"x-dictation-config": encodeURIComponent(JSON.stringify(config)) },
		});
		const data = await response.json();
		assert.equal(response.status, 200, data.message);
		assert.match(data.text, /数学|测试|mathematics|microphone/i);
	};
	assert.equal((await current()).model.state, "missing");
	assert.equal((await send(status, undefined, "POST")).status, 409);
	assert.equal((await fetch(base + status, { method: "POST" })).status, 403);
	await api(model, { folder: resolve(process.env.LH_DSH_QWEN_SOURCE!) });
	await until("model", "ready");
	assert.equal((await (await api(model, undefined, "PATCH")).json()).ok, true);
	await api(settings, selected, "PUT");
	await restart();
	assert.equal((await current()).runtime, "idle");
	assert.equal((await send(status, {})).status, 409);
	assert.equal((await send(model, {})).status, 400);
	// A bodyless installer request against an already installed copy must be
	// idempotent, with no implicit switch, load, or additional download.
	await api(model, undefined, "POST");
	assert.equal((await current()).runtime, "idle");
	assert.ok((await (await api("/api/settings")).json()).availableEngines.includes(selected.engine));
	await api(status, undefined, "POST");
	await transcribe(); // the first clip may arrive before preload completes
	await until("runtime", "ready");
	// A long pause after the first sentence must not lose that sentence.
	await transcribe(Buffer.concat([pcm], 90 * 32000));
	await api(settings, { ...selected, qwenPreload: true }, "PUT");
	await restart();
	await until("runtime", "ready"); // no mic request since restart
	if (process.env.LH_DSH_QWEN_IDLE === "1") {
		const start = performance.now();
		const elapsed = () => Math.round((performance.now() - start) / 1000);
		console.log("Qwen idle verification started", new Date().toISOString());
		for (;;) {
			await wait(elapsed() < 580 ? 20_000 : 500, undefined, { signal: t.signal });
			const state = (await current()).runtime;
			if (state === "idle") break;
			assert.equal(state, "ready");
			assert.ok(elapsed() < 620, "Qwen stayed loaded while idle");
		}
		assert.ok(elapsed() >= 595);
		console.log("Qwen unloaded after", elapsed(), "seconds");
		await api(settings, { ...selected, qwenPreload: true, language: "en" }, "PUT");
		assert.equal((await current()).runtime, "idle");
		await api(status, undefined, "POST");
		await transcribe();
		await until("runtime", "ready");
	}
	await api(settings, { ...selected, qwenPreload: false }, "PUT");
	await until("runtime", "idle");
	await api(settings, { ...selected, qwenPreload: true }, "PUT");
	await until("runtime", "ready");
	if (process.env.LH_DSH_QWEN_UI === "1") {
		const { default: puppeteer } = await import("puppeteer-core");
		const browser = await puppeteer.launch({
			...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
			headless: true, defaultViewport: { width: 730, height: 800 },
		});
		try {
			const page = await browser.newPage();
			await page.setRequestInterception(true);
			page.on("request", request => {
				if (new URL(request.url()).origin !== base) return void request.abort();
				void request.continue({ headers: { ...request.headers(), ...headers } });
			});
			await page.goto(base + "/chat/new");
			await page.locator('[data-testid="settings-entry"]').click();
			await page.locator('[data-testid="settings-nav-voice"]').click();
			const toggle = '[data-testid="voice-qwen-preload"]:not(:disabled)';
			const state = '[data-testid="voice-qwen-state"]';
			await page.waitForSelector(state + '[data-state="ready"]');
			// Rapid toggles can see the previous worker exiting before the new one is ready.
			for (const expected of ["idle", "ready"]) {
				await page.waitForSelector(toggle);
				await page.click(toggle);
				await until("runtime", expected);
				await page.waitForSelector(state + '[data-state="' + expected + '"]', { timeout: 12_000 });
			}
		} finally {
			await browser.close();
		}
	}
	if (process.env.LH_DSH_QWEN_LIGHT_SOURCE) {
		const light = selected.engine + "-q4";
		const lightModel = model + "-q4";
		const lightStatus = status + "-q4";
		assert.equal((await current(lightStatus)).runtimeInstalled, true);
		await api(lightModel, { folder: resolve(process.env.LH_DSH_QWEN_LIGHT_SOURCE) });
		await until("model", "ready", lightStatus);
		assert.equal((await current()).runtime, "ready");
		assert.equal((await current(lightStatus)).runtime, "idle");
		assert.equal((await send(lightStatus, undefined, "POST")).status, 409);
		assert.equal((await (await api(lightModel, undefined, "PATCH")).json()).ok, true);
		await api(settings, { ...selected, engine: light, qwenPreload: true }, "PUT");
		await until("runtime", "ready", lightStatus);
		assert.equal((await current()).runtime, "idle");
		assert.equal((await send(status, undefined, "POST")).status, 409);
		await transcribe(pcm, light);
		await restart();
		await until("runtime", "ready", lightStatus);
		await api(model, undefined, "DELETE");
		assert.equal((await current()).model.state, "missing");
		assert.equal((await current(lightStatus)).runtime, "ready");
		await transcribe(pcm, light);
		await api(lightModel, undefined, "DELETE");
		assert.equal((await current(lightStatus)).runtimeInstalled, false);
		assert.equal((await current(lightStatus)).model.state, "missing");
	}
	await api(settings, { engine: "sensevoice", qwenPreload: true }, "PUT");
	await until("runtime", "idle");
	assert.equal((await send(status, undefined, "POST")).status, 409);
	await api(model, undefined, "DELETE");
	assert.equal((await current()).model.state, "missing");
	assert.equal(fixture.requests.length, 0);
});
