import assert from "node:assert/strict";
import test from "node:test";
import { startPrivateBetaRunnerProvider } from "./provider.mjs";

const prompt = "Write one Markdown note about two pairs and present it.";
const input = [{ role: "user", content: prompt }];
const afterWrite = [...input, { role: "tool", content: "synthetic file created" }];
const afterPresent = [...afterWrite, { role: "tool", content: "synthetic file presented" }];
const tools = ["write", "present"].map(name => ({ type: "function", function: { name } }));

function post(provider, messages, options = {}) {
	return fetch(provider.baseURL + (options.route ?? "/chat/completions"), {
		method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
		headers: { Authorization: "Bearer " + (options.key ?? provider.syntheticKey), "Content-Type": "application/json" },
		body: JSON.stringify({ model: provider.model, stream: true, messages, tools }),
	});
}

test("live loopback fixture produces four fixed responses; not an app or a Windows window", async t => {
	const provider = await startPrivateBetaRunnerProvider();
	t.after(provider.close);
	const inputs = [input, afterWrite, afterWrite, afterPresent];
	for (const [index, messages] of inputs.entries()) {
		const response = await post(provider, messages);
		assert.equal(response.status, [200, 429, 200, 200][index]);
		const wire = await response.text();
		if (response.ok) {
			assert.ok(wire.endsWith("data: [DONE]\n\n"));
			const delta = JSON.parse(wire.slice(6).split("\n", 1)[0]).choices[0].delta;
			if (index === 0) assert.equal(delta.tool_calls[0].function.name, "write");
			if (index === 2) assert.equal(delta.tool_calls[0].function.name, "present");
			if (index === 3) assert.equal(delta.content, "Two pairs make four. The notes are in the presented Markdown.");
		}
	}
	assert.doesNotThrow(provider.assertOnlyScheduled);
	const attempts = provider.observations();
	assert.deepEqual(attempts.map(a => a.status), [200, 429, 200, 200]);
	assert.equal(attempts[1].messagesDigest, attempts[2].messagesDigest);
	assert.ok(Object.isFrozen(attempts));
	const fifth = await post(provider, afterPresent);
	assert.equal(fifth.status, 403);
	await fifth.body?.cancel();
	assert.throws(provider.assertOnlyScheduled, { message: "STOP_SYNTHETIC_PROVIDER_UNPROVED" });
});

test("unexpected auxiliary prompt, wrong auth and invalid route cannot count as classroom attempts", async t => {
	const provider = await startPrivateBetaRunnerProvider();
	t.after(provider.close);
	for (const [messages, options, status] of [
		[[{ role: "user", content: "synthetic background title" }], {}, 422],
		[input, { key: "wrong-synthetic-key" }, 403],
		[input, { route: "/other" }, 403],
	]) {
		const response = await post(provider, messages, options);
		assert.equal(response.status, status);
		await response.body?.cancel();
	}
	assert.equal(provider.observations().length, 0);
	assert.throws(provider.assertOnlyScheduled, { message: "STOP_SYNTHETIC_PROVIDER_UNPROVED" });
});

test("recovery with different messages refuses, rather than counting a different request as the retry", async t => {
	const provider = await startPrivateBetaRunnerProvider();
	t.after(provider.close);
	for (const [messages, status] of [
		[input, 200], [afterWrite, 429], [[...afterWrite, { role: "user", content: "different step" }], 422],
	]) {
		const response = await post(provider, messages);
		assert.equal(response.status, status);
		await response.body?.cancel();
	}
	assert.equal(provider.observations().length, 2);
	assert.throws(provider.assertOnlyScheduled, { message: "STOP_SYNTHETIC_PROVIDER_UNPROVED" });
});
