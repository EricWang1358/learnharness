import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { buildAnswer, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import { pendingQuestionOf } from "../../src/core/native-messages.ts";
import { host, prepareIsolatedApp } from "../fixtures/windows-private-beta-native-markdown/app.ts";
import { nativeFixture } from "../fixtures/windows-private-beta-native-markdown/worker.mjs";
import { feedback, model, note, noteName, plan, q1, secondFeedback, transfer } from "./tree-lesson.ts";

const mode = "--test-isolated-windows-classroom";
if (process.argv[2] === mode) {
	await serve();
} else {
	test("Windows product routes join the owned model editor, lesson, save grant and original readback", {
		skip: !nativeFixture || process.version !== "v26.15.0", timeout: 100_000,
	}, async t => {
		const { standalone, requests, launch } = await prepareIsolatedApp(t);
		await writeFile(join(standalone, "server.js"), "void import(" + JSON.stringify(pathToFileURL(import.meta.filename).href) + ");");
		const { child, ended } = launch(undefined, mode);
		let checkpoint = "start";
		child.on("message", (message: { fixture?: string; phase?: string; line?: string }) => {
			if (message.fixture === "checkpoint") checkpoint = message.phase ?? "unknown";
			if (message.fixture === "line") checkpoint += " at line " + message.line;
			if (message.fixture === "final" && child.connected) child.disconnect();
		});
		const [code, signal] = await ended;
		assert.equal(checkpoint, "verified", "isolated application failed at " + checkpoint + " after " + requests.length + " model calls");
		assert.deepEqual([code, signal], [2, null], "owner loss retires the standalone child");
		assert.equal(requests.length, plan.length);
		assert.ok(requests.every(r => r.model === model.model));
		assert.deepEqual(requests[6]?.messages, requests[7]?.messages);
	});
}

async function serve() {
	const listener = createServer((_req, res) => res.writeHead(404).end());
	const reach = (phase: string) => process.send?.({ fixture: "checkpoint", phase });
	try {
		await new Promise<void>(resolve => listener.listen(0, host, resolve));
		const address = listener.address();
		assert.ok(address && typeof address === "object");
		const origin = new URL("http://" + host + ":" + address.port);
		process.env.PORT = String(address.port);
		process.env.__NEXT_PRIVATE_ORIGIN = origin.origin;
		process.send!({ fixture: "listener", port: address.port });
		reach("listener");
		const { registerOwnedPrivateBeta } = await import("../../src/server/private-dsh-beta-instrumentation.ts");
		await registerOwnedPrivateBeta();
		await exercise(origin, reach);
		reach("verified");
	} catch (error) {
		// A fixture source line is sufficient for diagnostics. Never forward
		// assertion values, model traffic, profile data or stack traces.
		const line = error instanceof Error && error.stack?.match(/windows-product-classroom\.test\.ts:(\d+):/u)?.[1];
		if (line) process.send?.({ fixture: "line", line });
	}
	finally {
		listener.close();
		process.send?.({ fixture: "final" });
	}
}

async function exercise(origin: URL, reach: (phase: string) => void) {
	const { GET: status } = await import("../../app/api/dsh-model/route.ts");
	const { POST: select } = await import("../../app/api/dsh-model/selection/route.ts");
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: load } = await import("../../app/api/chats/[id]/route.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { privateDshBetaSaveMode, shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { turnFailure } = await import("../../src/server/turn-runs.ts");
	const request = (path: string, body?: unknown) => new Request(new URL(path, origin), {
		...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
		headers: { host: origin.host, origin: origin.origin, "sec-fetch-site": "same-origin", "content-type": "application/json",
			"x-learnharness-desktop": process.env.LH_DESKTOP_API_SECRET! },
	});
	const modelPath = "/api/dsh-model";
	const edit = (body: unknown) => select(request(modelPath + "/selection", body));
	const start = () => create(request("/api/chats", { title: "二叉树" }));
	try {
		reach("cold");
		assert.equal((await status(request(modelPath))).status, 503);
		assert.equal(privateDshBetaSaveMode(), "unavailable");
		assert.equal((await edit({ action: "list", token: "forbidden" })).status, 400);
		assert.equal((await edit({ action: "select", selection: { ...model, model: "a".repeat(2500) } })).status, 400);
		reach("choices");
		const list = await edit({ action: "list" });
		reach("listing-" + list.status);
		assert.equal(list.status, 200);
		assert.equal(list.headers.get("cache-control"), "no-store");
		const listed = await list.json();
		assert.deepEqual(listed.current, { status: "not-configured" });
		assert.ok(listed.choices.some((item: typeof model) => item.provider === model.provider && item.model === model.model));
		assert.doesNotMatch(JSON.stringify(listed), /TEST_MODEL_KEY|local-fixture|127\.0\.0\.1/u);
		reach("unconfigured");
		assert.equal((await start()).status, 503);
		assert.equal(chatStore.listChats().length, 0);
		reach("official efforts");
		const official = { provider: "deepseek-official", model: "deepseek-flash" };
		const levels = listed.choices.filter((choice: typeof model) =>
			choice.provider === official.provider && choice.model === official.model).map((choice: { effort: string }) => choice.effort);
		assert.deepEqual(levels.sort(), ["high", "low", "max", "off"]);
		for (const effort of levels) {
			reach("edit-" + effort);
			const selection = { ...official, effort };
			assert.deepEqual(await (await edit({ action: "select", selection })).json(), { status: "configured", selection });
			assert.deepEqual(await (await status(request(modelPath))).json(), { status: "configured", selection });
		}
		reach("edit");
		assert.equal((await edit({ action: "select", selection: { ...model, effort: "high" } })).status, 503);
		const saved = await edit({ action: "select", selection: model });
		assert.deepEqual(await saved.json(), { status: "configured", selection: model });
		assert.deepEqual(await (await status(request(modelPath))).json(), { status: "configured", selection: model });
		reach("create");
		const first = await start();
		assert.equal(first.status, 200);
		const { id } = await first.json() as { id: string };
		assert.equal((await start()).status, 409, "no unopenable second course");
		assert.equal(chatStore.listChats().length, 1);
		const record = () => chatStore.getChat(id)!;
		assert.deepEqual(record().settings?.model, { provider: model.provider, id: model.model });
		assert.equal(privateDshBetaSaveMode(), "confirm");
		assert.equal(privateDshBetaSaveMode(id), "unavailable");
		const path = "/api/chats/" + id;
		const params = { params: Promise.resolve({ id }) };
		const post = (input: unknown) => send(request("/api/chat", { chatId: id, input }));
		const turn = async (input: unknown) => {
			assert.equal((await post(input)).status, 200);
			const events = await stream(request(path + "/stream"), params);
			assert.equal(events.status, 200);
			const wire = await events.text();
			assert.ok(wire.includes("data: [DONE]") && !wire.includes('"type":"error"'));
			return wire;
		};
		const answer = (question: typeof q1, value: string) => {
			const pending = pendingQuestionOf(record().messages);
			assert.ok(pending);
			const { toolCallId, messageId, contentIndex, tool } = pending;
			const { options, optionOrder } = questionDisplayOptions(question.options, "quiz", false, toolCallId);
			const data = buildAnswer({
				id: toolCallId, question: question.question, mode: "single-select", kind: "quiz", options, optionOrder,
				correctIndices: resolveCorrect(question.correctAnswer, options).indices, explanation: question.explanation,
				createdAt: new Date().toISOString(),
			}, { values: [value], confidence: 50 }, tool);
			return { type: "answer", toolCallId, answer: data, occurrence: { messageId, contentIndex, toolCallId, toolName: tool } };
		};
		reach("diagnosis");
		await turn({ type: "text", text: "开始二叉树课，先诊断我的理解。", requestId: "start" });
		assert.equal(privateDshBetaSaveMode(id), "confirm");
		reach("wrong-answer");
		const wrong = answer(q1, "three_direct");
		reach("wrong-submit");
		assert.equal((await post({ type: "steers", steers: [{ customType: "probe-handoff" }] })).status, 409);
		const handoff = await turn(wrong);
		reach("handoff");
		assert.equal(turnFailure(id), undefined);
		assert.equal(isTurnRunning(id), false);
		assert.equal(pendingQuestionOf(record().messages)?.tool, "quiz");
		assert.ok(handoff.includes(feedback) && handoff.includes(transfer.question));
		assert.equal(record().messages.filter(m => m.role === "custom" && m.customType === "probe-handoff").length, 1);
		reach("feedback");
		assert.ok(JSON.stringify(record().messages).includes(feedback));
		reach("stale-answer");
		assert.equal((await post(wrong)).status, 409);
		reach("transfer");
		await turn(answer(transfer, "two_edges"));
		assert.ok(JSON.stringify(record().messages).includes(secondFeedback));
		// The packaged service receives only the app data root. DSH_HOME is
		// intentionally set by the service on the worker alone.
		assert.equal(process.env.DSH_HOME, undefined);
		const file = join(process.env.LH_DATA_DIR!, "dsh", "workspace", id, noteName);
		await assert.rejects(readFile(file), { code: "ENOENT" });
		const save = { type: "save-markdown", courseId: id, replyId: record().messages.at(-1)?.id, requestId: "save" };
		reach("confirmation");
		assert.equal((await post({ ...save, replyId: "stale" })).status, 409);
		assert.equal((await post({ ...save, file: "untrusted" })).status, 400);
		const saving = await turn(save);
		const waits = saving.split("\n").filter(line => line.includes('"type":"dsh_retry"')).map(line => JSON.parse(line.slice(6)));
		assert.deepEqual(waits, [{ type: "dsh_retry", waiting: true }, { type: "dsh_retry", waiting: false }]);
		assert.equal((await post(save)).status, 200);
		assert.equal((await post({ ...save, requestId: "again", replyId: record().messages.at(-1)?.id })).status, 409);
		reach("receipt");
		const { managedMarkdown } = await (await load(request(path), params)).json();
		assert.equal(managedMarkdown.name, noteName);
		assert.deepEqual(Object.keys(managedMarkdown).sort(), ["id", "name", "view"]);
		const read = (output: string) => load(request(path + "?view=markdown&output=" + output), params);
		assert.equal((await read("0".repeat(64))).status, 404);
		reach("read-original");
		const preview = await read(managedMarkdown.id);
		assert.equal(preview.headers.get("x-learnharness-note"), "original");
		assert.equal(preview.headers.get("cache-control"), "no-store");
		assert.equal(await preview.text(), note);
		await assert.rejects(readFile(file));
		assert.equal(settingsStore.readSettings(), null);
		reach("exit");
		await shutdownDshRuntime();
		assert.equal(await readFile(file, "utf8"), note);
		assert.equal((await read(managedMarkdown.id)).status, 404);
		assert.equal((await status(request(modelPath))).status, 503);
	} finally { await shutdownDshRuntime(); }
}
