import { test } from "node:test";
import assert from "node:assert/strict";
import { answerFailure, turnDiagnosticFor } from "../src/server/dsh-answer-failure.ts";
import { localize } from "../components/ui-messages.ts";

test("classroom diagnostics keep safe facts and the accepted input, never the raw provider error", () => {
	const route = { provider: "classroom-local", model: "example/model-2:fast" };
	const cause = { code: "AUTH", status: 401, reason: "invalid_api_key", body: "private-input" };
	const failure = new Error("DSH request failed: AUTH", { cause });
	const start = Date.now();
	const { at, ...info } = turnDiagnosticFor(failure, route, "message", "reply");
	assert.ok(at >= start && at <= Date.now());
	assert.deepEqual(info, { ...route, saved: "message", stage: "reply", code: "AUTH", status: 401, reason: "invalid_api_key" });
	const hidden = turnDiagnosticFor(new Error("private-input", { cause }),
		{ provider: "https://example.invalid/private-input", model: "sk-private-input" }, "answer", "sync");
	assert.equal(hidden.code, "REPLY_SYNC");
	assert.equal(hidden.saved, "answer");
	assert.doesNotMatch(JSON.stringify(hidden), /private-input|AUTH|invalid_api_key/);
});

test("unstructured errors use bounded hints and keep request, answer and handoff apart", () => {
	const route = { provider: "classroom-local", model: "example" };
	for (const [status, code] of [[401, "AUTH"], [403, "AUTH"], [429, "RATE_LIMIT"]] as const) {
		const info = turnDiagnosticFor(new Error("HTTP " + status + " private-input"), route, "request", "reply");
		assert.equal(info.code, code);
		assert.equal(info.status, status);
		assert.equal(info.saved, "request");
		assert.doesNotMatch(JSON.stringify(info), /private-input/);
	}
	assert.equal(turnDiagnosticFor(new Error("fetch failed"), route, "handoff", "handoff").code, "LESSON_HANDOFF");
	assert.equal(turnDiagnosticFor(new Error("Lesson ended: max-tokens"), route, "answer", "reply").code, "OUTPUT_LIMIT");
});

test("answer failures identify the failed follow-up without exposing provider text", () => {
	for (const [cause, hint] of [
		["Incomplete DSH question batch", "刷新状态"], ["HTTP 401", "访问权限"],
		["429", "请求受限"], ["ETIMEDOUT", "网络"], ["other", "无需重新答题"],
	] as const) {
		const message = answerFailure(new Error(cause + " private-input"));
		assert.ok(!message.includes("private-input"));
		assert.match(localize(message, "zh"), /^答案已保存/);
		assert.ok(localize(message, "zh").includes(hint));
		assert.equal(localize(message, "en"), message);
	}
});
