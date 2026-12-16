import assert from "node:assert/strict";
import type { SessionRequestId } from "@deepseek-ai/dsh-api-session-controller";
import { brandString } from "@deepseek-ai/dsh-brand";
import { writeFileAtomicSync } from "../../src/store/atomic-write.ts";
import { startHost } from "./host.ts";
import type { LegacyLessonReservation } from "../../src/core/contracts/dsh-classroom.ts";
import type { SessionId } from "@deepseek-ai/dsh-session";

const host = await startHost();
const { ctx } = host;
const sessionId = brandString<SessionId>("legacy-transaction-fixture");
const model = { provider: "classroom", model: "tutor" };
const old = { sessionId, inputId: "fixture-app-input", sourceHash: "a".repeat(64), token: "rejected-lease" };
const owner: LegacyLessonReservation = { ...old, token: "current-lease" };
const native = (text: string, requestId: string) => ctx.sessionController.prompt({
	sessionId, mode: "queue", requestId: brandString<SessionRequestId>(requestId), content: [{ type: "text", text }],
}, new AbortController().signal);

try {
	await host.reserveLegacy(old, model);
	assert.equal(ctx.agents.get(sessionId), undefined);
	await assert.rejects(host.discardLegacy(owner), /owner/);
	await assert.rejects(native("Native cannot preempt a reserved lease", "private-lease"),
		error => ["session/not-found", "session/writer-held"].includes((error as { code: string }).code));
	await host.discardLegacy(old);
	await host.reserveLegacy(owner, model);
	await assert.rejects(host.commitLegacy(old, { sessionId, instructions: "Teach arithmetic.", model }), /cannot be published/);
	await assert.rejects(host.recoverLegacy(sessionId, owner.inputId, owner.sourceHash), /preparing/);
	assert.equal(ctx.agents.get(sessionId), undefined);
	writeFileAtomicSync("app-acceptance.json", JSON.stringify({ sessionId, id: owner.inputId }), { allowInPlaceFallback: false });
	const lesson = await host.commitLegacy(owner, { sessionId, instructions: "Teach arithmetic.", model });
	const agent = ctx.agents.get(sessionId)!;
	try {
		await assert.rejects(host.recoverLegacy(sessionId, owner.inputId, owner.sourceHash), /No completed/);
		await assert.rejects(lesson.prompt({ text: "Unidentified first prompt", inputId: "wrong" }), /Only the identified/);
		await native("Native cannot preempt a published first turn", "native-before-first");
		await agent.whenIdle();
		const before = await ctx.sessionQuery.readSession(sessionId);
		assert.ok(before.events.some(event => event.type === "turn/end" && event.data.reason.kind === "blocked"));
		assert.ok(!before.events.some(event => event.type === "step/start"));
		assert.equal(await lesson.prompt({ graphContext: "Bounded archive for algebra.", text: "Continue my algebra.", inputId: owner.inputId }), "Classroom response");
		await assert.rejects(host.recoverLegacy(sessionId, "other-input", owner.sourceHash), /No completed/);
		await assert.rejects(host.recoverLegacy(sessionId, owner.inputId, "b".repeat(64)), /for this source/);
		const result = await host.recoverLegacy(sessionId, owner.inputId, owner.sourceHash);
		assert.deepEqual(result.receipt, { inputId: owner.inputId });
		assert.equal(result.nativeInputs, undefined);
		assert.throws(() => lesson.finishLegacy(old), /does not match/);
		await native("Native cannot run before the classroom persists the first reply", "native-before-ack");
		await agent.whenIdle();
		assert.equal((await ctx.sessionQuery.readSession(sessionId)).events.filter(event => event.type === "step/start").length, 1);
		writeFileAtomicSync("app-result.json", JSON.stringify({ inputId: owner.inputId, complete: true }), { allowInPlaceFallback: false });
		lesson.finishLegacy(owner);
		await native("Native after classroom acknowledgement.", "native-after-ack");
		await agent.whenIdle();
		await ctx.sessions.flush(agent.session);
		assert.equal((await ctx.sessionQuery.readSession(sessionId)).events.filter(event => event.type === "step/start").length, 2);
	} finally {
		await lesson.close();
	}
} finally {
	await host.close();
}
