import assert from "node:assert/strict";
import type { WebEntryUrl } from "@deepseek-ai/dsh-host-webserver";
import { startHost } from "./host.ts";

let executions = 0;
const probe = {
	name: "probe",
	description: "Pose a diagnostic question",
	parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
	async execute(_id: string, input: unknown) {
		executions++;
		assert.deepEqual(input, { question: "2+2?" });
		if (executions === 1) throw new Error("Please correct the question");
		return { text: "Question posed", waitForAnswer: true };
	},
};
const host = await startHost();
try {
	const web = await fetch(host.ctx.webApp.getAdvertisedUrl());
	assert.equal(web.status, 401, "native Web UI requires its launch URL");
	await web.body?.cancel();
	const entries: WebEntryUrl[] = [];
	host.ctx.emit(host.ctx.webServer, "webserver/entry-url", host.ctx.webApp.getAdvertisedUrl(), entries);
	assert.ok(entries.some(entry => entry.open && new URL(entry.url).origin === host.ctx.webServer.getOrigin()));
	assert.ok(host.ctx.llm.listProviders().some(route => route.id === "classroom"));
	const lesson = {
		sessionId: "session-algebra", instructions: "algebra {{literal}}",
		model: { provider: "classroom", model: "tutor" },
	};
	const resume = process.argv[2] === "resume";
	await assert.rejects(host.openLesson({ ...lesson, model: { provider: "missing", model: "tutor" } }));
	const algebra = await host.openLesson({ ...lesson, tools: [probe] }, resume);
	await assert.rejects(host.openLesson(lesson, true), /active/);
	if (resume) {
		const [pending] = algebra.questions;
		assert.ok(pending);
		assert.deepEqual(pending.input, { question: "2+2?" });
		assert.equal(pending.name, "probe");
		assert.equal(pending.callId, "probe-1");
		assert.equal(executions, 0);
		await assert.rejects(algebra.prompt("bypass"), /pending/);
		const answer = { seq: pending.seq, text: "Learner chose four" };
		await assert.rejects(algebra.answer([{ ...answer, seq: pending.seq + 1 }]), /pending/);
		const submitted = algebra.answer([answer]);
		await assert.rejects(algebra.answer([answer]), /unavailable/);
		assert.equal(await submitted, "next reply");
		await algebra.close();
		const restored = await host.openLesson({ ...lesson, tools: [probe] }, true);
		assert.deepEqual(restored.questions, []);
		await assert.rejects(restored.answer([answer]), /pending/);
	} else {
		const biology = await host.openLesson({
			...lesson, sessionId: "session-biology", instructions: "biology",
		});
		const first = algebra.prompt("first question");
		await assert.rejects(algebra.prompt("duplicate question"), /unavailable/);
		assert.equal(await first, "first reply");
		assert.equal(await biology.prompt("second subject"), "next reply");
		await biology.close();
		await assert.rejects(biology.prompt("late question"), /unavailable/);
		const reopened = await host.openLesson({
			...lesson, sessionId: "session-biology", instructions: "biology",
		}, true);
		await reopened.close();
		assert.equal(await algebra.prompt("next question"), "");
		assert.equal(executions, 2);
		assert.equal(algebra.questions.length, 1);
	}
} finally {
	await Promise.all([host.close(), host.close()]);
}
