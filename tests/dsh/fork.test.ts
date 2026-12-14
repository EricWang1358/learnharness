import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { SessionModel } from "../../components/session-core.ts";
import { tutorFixture } from "./upstream.ts";

test("H46: only the second sending view moves to a new course with independent progress", { timeout: 60_000 }, async t => {
	let shutdown: (() => Promise<void>) | undefined;
	const waiting = Promise.withResolvers<void>();
	const { home, requests } = await tutorFixture(t, attempt => {
		if (attempt === 2) { waiting.resolve(); return; }
		return attempt === 1 ? "Completed lesson" : "Branch answer";
	}, () => shutdown?.());
	const data = process.env.LH_DATA_DIR = resolve(home, "app");
	process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	process.env.OPENROUTER_API_KEY = "local-fixture";
	const dsh = resolve(data, "dsh/home");
	await mkdir(dsh, { recursive: true });
	const patch = await readFile(resolve(home, "cordis.patch.yml"), "utf8");
	await writeFile(resolve(dsh, "cordis.patch.yml"), patch.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { chatStore } = await import("../../src/store/chats.ts");
	const { writeSettings } = await import("../../src/store/settings.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { POST: steer } = await import("../../app/api/chats/[id]/steer/route.ts");
	const { runningTurn, abortTurn } = await import("../../src/server/turn-runs.ts");
	writeSettings({ models: { strong: { model: { provider: "classroom", id: "tutor" } } } });
	const { id } = chatStore.createChat("Original");
	const send = (text: string) => POST(new Request("http://localhost/api/chat", {
		method: "POST", headers: { "x-lh-view": "parent" },
		body: JSON.stringify({ chatId: id, input: { type: "text", text } }),
	}));
	const initial = await send("Before fork");
	assert.equal(initial.status, 200, await initial.text());
	await new Response(runningTurn(id)?.subscribe()).text();
	const initialMessages = chatStore.getChat(id)!.messages;
	const parent = await send("Parent only");
	assert.equal(parent.status, 200, await parent.text());
	await waiting.promise;
	assert.equal((await send("Same view")).status, 409);
	let branchId = "";
	const model = new SessionModel({
		chatId: id, initialMessages, waitMaxMs: 0, onFork: child => { branchId = child; },
		fetch: async (url, init) => {
			assert.equal(url, "/api/chat");
			return POST(new Request("http://localhost/api/chat", init));
		},
	});
	try {
		assert.ok(await model.send({ type: "text", text: "Peer only" }));
		assert.ok(branchId && branchId !== id);
		await new Response(runningTurn(branchId)?.subscribe()).text();
		assert.ok(runningTurn(id));
		assert.equal(chatStore.listChats().length, 2);
		const branch = chatStore.getChat(branchId)!;
		assert.deepEqual(branch.messages.slice(0, initialMessages.length), initialMessages);
		assert.equal(branch.turns?.length, 1);
		assert.match(JSON.stringify(branch.messages), /Peer only.*Branch answer/);
		assert.doesNotMatch(JSON.stringify(requests[2]!.messages), /Parent only|Same view/);
		assert.doesNotMatch(JSON.stringify(chatStore.getChat(id)), /Peer only|Branch answer/);
		await t.test("H49: a reattached composer forks without a duplicate POST or a parked steer", async () => {
			let next = "";
			let posts = 0;
			const peer = new SessionModel({
				chatId: id, initialMessages, waitMaxMs: 0, onFork: child => { next = child; },
				fetch: async (url, init) => {
					posts++;
					assert.equal(url, `/api/chats/${id}/steer`);
					return steer(new Request("http://localhost" + url, init), { params: Promise.resolve({ id }) });
				},
			});
			assert.ok(await peer.steer("Peer in flight"));
			assert.equal(posts, 1);
			assert.deepEqual(peer.getState().steerQueue, []);
			assert.ok(next && next !== branchId && next !== id);
			await new Response(runningTurn(next)?.subscribe()).text();
			assert.equal(chatStore.listChats().length, 3);
			assert.match(JSON.stringify(chatStore.getChat(next)?.messages), /Peer in flight.*Branch answer/);
			assert.doesNotMatch(JSON.stringify(chatStore.getChat(id)), /Peer in flight/);
			assert.ok(runningTurn(id));
		});
	} finally {
		abortTurn(id);
	}
});
