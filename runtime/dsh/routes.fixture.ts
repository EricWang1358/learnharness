import assert from "node:assert/strict";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { startHost } from "./host.ts";

const host = await startHost();
try {
	const { llm } = host.ctx;
	const ember = { provider: "openrouter", model: "meta/muse-ember-1.1:free" };
	const vision = { provider: "opencode-go", model: "deepseek-v4.1-flash" };
	for (const [slot, route, effort] of [
		["strong", ember, "max"], ["cheap", ember, "high"], ["vision", vision, "low"],
	] as const) {
		assert.ok((await llm.listModels(route.provider)).some(entry => entry.id === route.model));
		const info = await llm.resolveModelInfo(route.provider, route.model);
		assert.ok(info.reasoning?.efforts.some(entry => entry.id === effort));
		if (slot === "vision") assert.ok(info.inputModalities?.includes("image"));
		const lesson = await host.openLesson({
			sessionId: `test-${slot}`, instructions: "Answer briefly",
			model: { ...route, reasoningEffort: ReasoningEffortId(effort) },
		});
		if (slot === "vision") {
			const image = {
				type: "image" as const, mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			};
			await assert.rejects(lesson.prompt({ text: slot, images: [{ ...image, data: "broken" }] }));
			const interrupted = lesson.prompt({ text: slot, images: [image] });
			lesson.cancel();
			await assert.rejects(interrupted, /cancel/i);
			assert.equal(await lesson.prompt({ text: slot, images: [image] }), "OK");
		} else {
			assert.equal(await lesson.prompt(slot), "OK");
		}
		await lesson.close();
	}
	for (const route of [ember, vision]) {
		const lesson = await host.openLesson({
			sessionId: `retry-${route.provider}`, instructions: "Answer briefly", model: route,
		});
		await assert.rejects(lesson.prompt("retry"), /RATE_LIMIT/);
		await lesson.close();
	}
} finally {
	await host.close();
}
