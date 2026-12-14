import assert from "node:assert/strict";
import type { WebEntryUrl } from "@deepseek-ai/dsh-host-webserver";
import { startHost } from "./host.ts";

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
	const algebra = await host.openLesson(lesson, resume);
	await assert.rejects(host.openLesson(lesson, true), /active/);
	if (resume) {
		assert.equal(await algebra.prompt("next question"), "next reply");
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
	}
} finally {
	await Promise.all([host.close(), host.close()]);
}
