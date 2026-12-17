import { test } from "node:test";
import assert from "node:assert/strict";
import { answerFailure } from "../src/server/dsh-answer-failure.ts";
import { localize } from "../components/ui-messages.ts";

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
