import assert from "node:assert/strict";
import test from "node:test";
import { tutorFixture } from "./upstream.ts";

test("the tutor records long UTF-8 lessons exactly across a rate-limit retry", async t => {
	const { endpoint, requests } = await tutorFixture(t, attempt => attempt === 1 ? 429 : "ok");
	// Exceed the HTTP read buffer so the transport can split a multibyte character.
	const message = "请保存本课笔记📚".repeat(12_000);
	const body = JSON.stringify({ model: "tutor", messages: [message], tools: [] });
	for (const status of [429, 200]) {
		const response = await fetch(endpoint + "/chat/completions", {
			method: "POST", headers: { "Content-Type": "application/json" }, body,
		});
		assert.equal(response.status, status);
		await response.text();
	}
	assert.equal(requests.length, 2);
	for (const call of requests) assert.ok(call.messages[0] === message, "the recorded lesson must preserve every character");
});
