import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { tutorFixture } from "../../tests/dsh/upstream.ts";

test("H11–H13: DSH preserves model efforts, retry limits and image input", {
	timeout: 90_000,
}, async t => {
	const { home, env, requests, auth, endpoint } = await tutorFixture(t, attempt => attempt <= 3 ? "OK" : 429);
	const example = await readFile(join(import.meta.dirname, "providers.example.yml"), "utf8");
	const patch = example.replace("https://openrouter.ai/api/v1", endpoint)
		.replace("provider: opencode-go", `provider: opencode-go\n        baseURL: ${endpoint}`)
		.replace("maxRetries: 5", "backoff: { initialDelayMs: 5, maxDelayMs: 10, jitterRatio: 0 }")
		.replace("apiKeyEnv: OPENCODE_API_KEY", "apiKeyEnv: OPENCODE_API_KEY\n        retryPolicy: { mode: normal, maxRetries: 0 }");
	assert.doesNotMatch(patch, /https:/);
	await appendFile(join(home, "cordis.patch.yml"), patch);
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "routes.fixture.ts")], {
		cwd: home, timeout: 65_000, windowsHide: true, signal: t.signal,
		env: { ...env, OPENROUTER_API_KEY: "fixture-router", OPENCODE_API_KEY: "fixture-go" },
	});
	assert.deepEqual(requests.slice(0, 3).map(req => [req.model, req.reasoning?.effort ?? req.reasoning_effort]), [
		["meta/muse-ember-1.1:free", "max"],
		["meta/muse-ember-1.1:free", "high"],
		["deepseek-v4.1-flash", "low"],
	]);
	const visual = requests[2]!.messages.find(message => JSON.stringify(message).includes('"image_url"'));
	const encoded = /data:image\/webp;base64,([a-zA-Z0-9+/=]+)/.exec(JSON.stringify(visual))?.[1];
	assert.ok(encoded, "DSH must send the normalized image, not just an attachment reference");
	const bytes = Buffer.from(encoded, "base64");
	assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
	assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
	assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
	assert.deepEqual(auth.slice(0, 3), ["router", "router", "go"]);
	assert.deepEqual(auth.slice(3), [...Array(6).fill("router"), "go"]);
});
