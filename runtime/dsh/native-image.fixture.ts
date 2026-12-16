import assert from "node:assert/strict";
import { brandString } from "@deepseek-ai/dsh-brand";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { LessonResult } from "../../src/core/contracts/dsh-classroom.ts";
import { startHost } from "./host.ts";

const results: LessonResult[] = [];
const waiting: (() => void)[] = [];
const host = await startHost((_id, _busy, result) => {
	if (!result) return;
	results.push(result);
	waiting.shift()?.();
});

async function next(index: number) {
	while (results.length <= index) await new Promise<void>(resolve => waiting.push(resolve));
	return results[index]!;
}

try {
	const sessionId = brandString<SessionId>("native-image-interaction");
	const options = {
		sessionId,
		instructions: "Teach from native input.",
		model: { provider: "classroom", model: "tutor" },
		tools: [],
	};
	const lesson = await host.openLesson(options);
	const agent = host.ctx.agents.get(sessionId)!;
	const attachments = agent.ctx.get("attachments");
	assert.ok(attachments);
	const admitted = await attachments.admitPromptContent([{
		type: "image",
		mediaType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		name: "dot.png",
	}]);
	const image = admitted[0];
	assert.ok(image?.type === "image");
	const native = (rpcId: string, content: Parameters<typeof createUserMessage>[0]["content"]) => createUserMessage({
		source: { kind: "user" as const, rpcId }, content,
	});

	agent.followup(native("native-mixed", [{ type: "text", text: "Native image note" }, image]));
	const first = await next(0);
	assert.equal(first.nativeInputs?.length, 1);
	assert.equal(first.nativeInputs[0]?.text, "Native image note");
	assert.equal(first.nativeInputs[0]?.images?.length, 1);
	assert.equal(first.nativeInputs[0]?.images?.[0]?.type, "image");
	assert.equal(first.nativeInputs[0]?.images?.[0]?.mimeType, image.attachment.mediaType);
	assert.ok(first.nativeInputs[0]?.images?.[0]?.data.length);

	agent.followup(native("native-image-only", [image]));
	const second = await next(1);
	assert.deepEqual(second.nativeInputs?.map(input => [input.text, input.images?.length]), [["", 1]]);

	await lesson.close();
	const restored = await host.openLesson(options, true);
	assert.deepEqual(restored.result("", true).nativeInputs, second.nativeInputs);
	await restored.close();
} finally {
	await host.close();
}
