import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ImageSnapshot } from "../../src/core/contracts/chat.ts";
import type { RetestPage, RetestRef } from "../../src/core/dsh-workspace.ts";

test("desktop retest creation validates the final source before committing a new classroom", async t => {
	const parent = fs.realpathSync.native(os.tmpdir());
	const home = fs.mkdtempSync(path.join(parent, "lh-retest-birth-"));
	const capability = randomBytes(32).toString("hex");
	const environment = {
		HOME: home, USERPROFILE: home, LH_DATA_DIR: path.join(home, "app"), LH_AUTH_FILE: path.join(home, "auth.json"),
		LH_DSH_DESKTOP_PROVIDERS: "1", LH_DESKTOP_SERVER: "1", LH_WINDOWS_PRIVATE_DSH_BETA: "0",
		LH_DESKTOP_API_SECRET: capability, LH_DSH_RUNTIME_DIR: "",
	};
	const previous = Object.keys(environment).map(k => [k, process.env[k]] as const);
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		assert.equal(path.dirname(fs.realpathSync.native(home)), parent);
		fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
	});
	Object.assign(process.env, environment);
	assert.equal(os.homedir(), home);
	const { POST } = await import("../../app/api/chats/route.ts");
	const { courses, stores: { chatStore } } = await import("../../src/server/index.ts");
	const { hashText } = await import("../../src/server/dsh-workspaces.ts");
	const { retestRequest } = await import("../../src/server/dsh-retest.ts");
	const { exerciseVersion, withBook } = await import("../../dsh-plugin/sync/store.mjs");
	const { assistedPractice } = await import("../helpers/session-query-fixtures.ts");
	const root = path.join(home, "workspace");
	fs.mkdirSync(root);
	const space = courses.register(root).id;
	const create = (ref?: RetestRef) => POST(new Request("http://localhost/api/chats", {
		method: "POST", headers: { "x-lh-workspace": "1", "x-learnharness-desktop": capability },
		body: JSON.stringify({ title: "Practice", kind: "practice", workspace: { mode: "learn", space },
			...(ref && { retestBatch: { order: "list", items: [ref] } }) }),
	}));
	const state = () => ({ ids: chatStore.listChats().map(row => row.id).sort(), index: courses.read() });

	await t.test("a same-ID rewrite between selection and figure lookup returns 409 without creating an empty course", async t => {
		const course = chatStore.createChat("Shared source").id;
		courses.birth(course, "read-only");
		const id = hashText("exercise");
		const question = { id, time: 1, question: "Pick one", options: ["A", "B"], multiple: false, grade: "incorrect" as const };
		const publish = (revision: number) => withBook(root, book => {
			const item = { ...question, multiple: revision > 1 };
			return book.publish({ source: hashText("source"), channel: "plugin", projection: 3, revision, updated: 1,
				directory: "DSHLearn/Shared", title: "Shared", mastery: [], attempts: [item],
				rows: [{ id: hashText("row"), time: 1, who: "teacher", tag: "question", text: JSON.stringify(item) }] });
		});
		const key = publish(1);
		courses.edit(index => { index.courses[course]!.syncId = key; });
		const before = state();
		t.after(() => {
			const after = state();
			t.diagnostic("same-ID rewrite, extra chats " + (after.ids.length - before.ids.length));
			assert.deepEqual(after, before, "stale selections cannot leave a new chat or course");
		});
		const read = chatStore.getChat;
		let reads = 0;
		t.mock.method(chatStore, "getChat", (value: string) => {
			if (value === course && ++reads === 2) publish(2);
			return read(value);
		});
		const response = await create({ id, course, questionVersion: exerciseVersion(question) });
		assert.equal(reads, 2);
		assert.equal(response.status, 409);
	});

	const image: ImageSnapshot = { mimeType: "image/png", width: 1, height: 1,
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
	const snapshotId = createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex");
	function figure(damaged = false) {
		const messages = structuredClone(assistedPractice.messages);
		const pose = messages[0];
		assert.ok(pose?.role === "assistant" && pose.content[0]?.type === "toolCall");
		const imageSnapshots = { [snapshotId]: image };
		// A damaged second snapshot fails the real store check after a successful first copy.
		if (damaged) imageSnapshots["f".repeat(64)] = image;
		Object.assign(pose.content[0].arguments, { attachments: Object.keys(imageSnapshots).map(snapshotId => ({ snapshotId })) });
		const course = chatStore.createChat("Source figure", "practice", { messages, imageSnapshots }).id;
		courses.birth(course, "read-only");
		const page = retestRequest(courses, chatStore, { action: "retest-list", space }) as RetestPage;
		const ref = page.selectable.find(row => row.course === course);
		assert.ok(ref);
		return ref;
	}

	await t.test("a failed second image copy removes only the newly created empty practice", async t => {
		const ref = figure(true);
		const before = state();
		const source = chatStore.getChat(ref.course);
		t.after(() => {
			assert.deepEqual(chatStore.getChat(ref.course), source);
			const after = state();
			t.diagnostic("corrupt image, extra chats " + (after.ids.length - before.ids.length));
			assert.deepEqual(after, before, "a partially copied retest must not leave an empty course");
		});
		assert.equal((await create(ref)).status, 503);
	});

	await t.test("a failed image copy cannot discard work committed by another writer", async t => {
		const ref = figure();
		let target = "";
		t.mock.method(chatStore, "saveImageSnapshot", (id: string) => {
			target = id;
			chatStore.saveMessages(id, [{ id: "answer", timestamp: 1, role: "user", content: "Keep this answer" }]);
			throw new Error("cannot write snapshot");
		});
		t.after(() => {
			const kept = chatStore.getChat(target)?.messages[0]?.id === "answer";
			t.diagnostic("concurrent answer preserved " + kept);
			assert.ok(kept);
		});
		assert.equal((await create(ref)).status, 503);
	});

	await t.test("a valid retest copies its original image and an ordinary practice has no retest batch", async () => {
		const ref = figure();
		const response = await create(ref);
		assert.equal(response.status, 200);
		const { id } = await response.json();
		assert.deepEqual(chatStore.getChat(id)?.imageSnapshots, { [snapshotId]: image });
		assert.deepEqual(courses.read().courses[id]?.retestBatch, { order: "list", items: [ref] });
		const ordinary = await create();
		assert.equal(ordinary.status, 200);
		const other = (await ordinary.json()).id;
		assert.equal(chatStore.getChat(other)?.imageSnapshots, undefined);
		assert.equal(courses.read().courses[other]?.retestBatch, undefined);
	});
});
