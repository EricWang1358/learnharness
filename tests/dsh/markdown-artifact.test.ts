import assert from "node:assert/strict";
import { link, mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { tutorFixture } from "./upstream.ts";

test("ordinary DSH writes and presents an actual Markdown output; the classroom reads only that committed file", {
	timeout: 90_000,
}, async t => {
	const filename = "worksheet.md";
	const markdown = "# Addition worksheet\n\n- Count two groups.\n- 合计：四。\n\n<strong>Literal markup</strong>\n";
	const final = "The worksheet is ready. This reply is not the file.";
	const present = { name: "present", input: { files: [{ path: filename }] } };
	let shutdown: (() => Promise<void>) | undefined;
	const { home, requests } = await tutorFixture(t, n => {
		if (n === 1) return { name: "write", input: { file_path: filename, content: markdown } };
		if (n === 2 || n === 4) return present;
		return final;
	}, () => shutdown?.());
	const data = process.env.LH_DATA_DIR = join(home, "app");
	const auth = process.env.LH_AUTH_FILE = join(home, "auth.json");
	process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	process.env.LH_TAURI_SERVICE_BRIDGE = "1";
	process.env.LH_DESKTOP_SERVER = "1";
	process.env.DSH_TELEMETRY_DISABLED = "1";
	process.env.OPENROUTER_API_KEY = "fixture-router";
	const secret = process.env.LH_DESKTOP_API_SECRET = "e".repeat(64);
	await writeFile(auth, "{}");
	const modelHome = join(data, "dsh", "home");
	await mkdir(modelHome, { recursive: true });
	await writeFile(join(modelHome, "cordis.patch.yml"), (await readFile(join(home, "cordis.patch.yml"), "utf8"))
		.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));

	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: output } = await import("../../app/api/chats/[id]/dsh-markdown/route.ts");
	const { dshPickerModels, shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	settingsStore.writeSettings({ version: 1, models: {
		strong: { model: { provider: "classroom", id: "tutor" }, thinkingLevel: "off" },
	} });

	const context = (id: string) => ({ params: Promise.resolve({ id }) });
	function request(path: string, opts: { body?: unknown; untrusted?: boolean; origin?: string } = {}) {
		return new Request("http://127.0.0.1" + path, {
			...(opts.body === undefined ? {} : { method: "POST", body: JSON.stringify(opts.body) }),
			headers: {
				"Content-Type": "application/json", ...(!opts.untrusted ? { "x-learnharness-desktop": secret } : {}),
				...(opts.origin ? { Origin: opts.origin } : {}),
			},
		});
	}
	async function newCourse() {
		const response = await create(request("/api/chats", { body: { title: "Addition" } }));
		assert.equal(response.status, 200);
		return (await response.json() as { id: string }).id;
	}
	async function turn(id: string, requestId: string, text: string) {
		const ack = await send(request("/api/chat", { body: { chatId: id, input: { type: "text", requestId, text } } }));
		assert.equal(ack.status, 200, await ack.text());
		const settled = await stream(request("/api/chats/" + id + "/stream"), context(id));
		assert.equal(settled.status, 200);
		const wire = await settled.text();
		assert.match(wire, /\[DONE\]/);
		assert.doesNotMatch(wire, /"type":"error"/);
	}
	const pathFor = (id: string) => "/api/chats/" + id + "/dsh-markdown";
	async function list(id: string) {
		const response = await output(request(pathFor(id)), context(id));
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		return (await response.json() as { outputs: { id: string; name: string; size: number }[] }).outputs;
	}
	const id = await newCourse();
	const other = await newCourse();
	assert.equal((await output(request(pathFor(id), { untrusted: true }), context(id))).status, 403);
	assert.equal((await output(request(pathFor(id), { origin: "http://unrelated.invalid" }), context(id))).status, 403);
	assert.deepEqual(await list(id), []);
	assert.equal(requests.length, 0);

	await turn(id, "create-markdown", "Make a new worksheet as a Markdown document and present it.");
	assert.equal(requests.length, 3);
	assert.ok(requests[0]?.tools.some(tool => tool.function.name === "write"));
	assert.ok(requests[1]?.tools.some(tool => tool.function.name === "present"));
	assert.ok(chatStore.getChat(id)?.messages.some(message => message.role === "assistant" && message.api === "dsh" &&
		JSON.stringify(message.content).includes(final)));
	const workspace = join(data, "dsh", "workspace");
	const file = join(workspace, filename);
	const transcript = join(data, "chats", id + ".json");
	const persistedApp = await readFile(transcript);
	assert.deepEqual(await readFile(file), Buffer.from(markdown), "the official write actually created the file");
	if (process.getuid === undefined) {
		assert.deepEqual(await list(id), [], "no classroom download on a platform without a verified owner");
		return;
	}

	const items = await list(id);
	assert.equal(items.length, 1);
	const item = items[0]!;
	assert.deepEqual(Object.keys(item).sort(), ["id", "name", "size"]);
	assert.match(item.id, /^[a-f0-9]{64}$/);
	assert.equal(item.name, filename);
	assert.equal(item.size, Buffer.byteLength(markdown));
	const downloadFor = (owner: string) => pathFor(owner) + "?output=" + item.id;
	const downloaded = await output(request(downloadFor(id)), context(id));
	assert.equal(downloaded.status, 200);
	assert.equal(downloaded.headers.get("x-content-type-options"), "nosniff");
	assert.equal(downloaded.headers.get("content-disposition"), 'attachment; filename="worksheet.md"');
	assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), Buffer.from(markdown));
	assert.equal((await output(request(downloadFor(other)), context(other))).status, 404);
	assert.equal((await output(request(downloadFor(id), { untrusted: true }), context(id))).status, 403);

	await t.test("the actual classroom viewer opens verified bytes as literal text and ignores a late previous-course reply", async st => {
		const { window, document } = parseHTML('<!doctype html><html><body><main id="mount"></main></body></html>');
		const globals = { window, document, HTMLElement: window.HTMLElement, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true };
		const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
		Object.assign(globalThis, globals);
		const { createRoot } = await import("react-dom/client");
		const { DshMarkdownOutput } = await import("../../components/dsh-markdown-output.tsx");
		const host = document.querySelector("#mount")!;
		const root = createRoot(host);
		let nextPreview: "invalid" | "oversized" | "hold" | undefined;
		const hold = Promise.withResolvers<void>();
		let delayedSignal: AbortSignal | null | undefined;
		const requested: string[] = [];

		const browserFetch = st.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
			assert.equal(typeof input, "string");
			const local = input as string;
			assert.ok(local.startsWith(pathFor(id)) || local.startsWith(pathFor(other)));
			assert.equal(options?.redirect, "error");
			assert.equal(options?.credentials, "same-origin");
			requested.push(local);
			const owner = local.startsWith(pathFor(id)) ? id : other;
			const actual = await output(request(local), context(owner));
			if (!local.includes("?output=")) return actual;
			const mode = nextPreview;
			nextPreview = undefined;
			// Still exercise the real authenticated endpoint before substituting
			// malformed transport bytes or holding its real response.
			assert.equal(actual.status, 200);
			if (mode === "invalid") return new Response(Uint8Array.of(0xff), { headers: actual.headers });
			if (mode === "oversized") return new Response("X".repeat(32 * 1024 + 1), { headers: actual.headers });
			if (mode === "hold") {
				delayedSignal = options?.signal;
				await hold.promise;
			}
			return actual;
		});

		const render = (courseId: string, replyId: string) => act(async () => {
			root.render(createElement(DshMarkdownOutput, { chatId: courseId, replyId }));
		});
		async function until(check: () => boolean) {
			for (let i = 0; i < 120 && !check(); i++) await act(async () => wait(20));
			assert.ok(check(), "the expected real React view became visible");
		}
		const button = () => host.querySelector("button");
		async function click() {
			const target = button();
			assert.ok(target);
			await act(async () => { target.dispatchEvent(new window.Event("click", { bubbles: true })); });
		}
		try {
			await render(id, "committed-reply-a");
			await until(() => button()?.textContent === "View Markdown");
			assert.match(host.textContent ?? "", /worksheet\.md/);
			assert.equal(host.querySelector("a"), null);
			await render(id, "committed-reply-a");
			assert.deepEqual(requested, [pathFor(id)], "a render of the same durable reply doesn't poll");
			await click();
			await until(() => host.querySelector("pre")?.textContent === markdown);
			assert.equal(host.querySelector("pre strong"), null, "artifact markup is a text node, never an element");

			await click();
			assert.equal(host.querySelector("pre"), null);
			nextPreview = "invalid";
			await click();
			await until(() => host.querySelector('[role="status"]') !== null);
			assert.equal(host.querySelector("pre"), null, "an invalid UTF-8 response stays unreadable");
			nextPreview = "oversized";
			await click();
			await until(() => host.querySelector('[role="status"]') !== null);
			assert.equal(host.querySelector("pre"), null, "oversized data is not displayed");

			nextPreview = "hold";
			await click();
			await until(() => !!delayedSignal);
			await render(other, "committed-reply-b");
			assert.equal(delayedSignal?.aborted, true, "leaving the classroom cancels its preview");
			await act(async () => { hold.resolve(); await wait(20); });
			assert.equal(host.textContent, "", "a late response and an empty other course never show the old file");
			assert.equal(host.querySelector("pre"), null);
		} finally {
			hold.resolve();
			await act(async () => root.unmount());
			browserFetch.mock.restore();
			for (const [key, property] of originals) {
				if (property) Object.defineProperty(globalThis, key, property);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	await shutdownDshRuntime();
	assert.deepEqual(await list(id), [], "an output GET does not start the DSH runtime");
	assert.ok((await dshPickerModels()).some(model => model.id === "tutor"), "an existing app operation restarted the host");
	assert.deepEqual(await list(id), [item], "the receipt is from the replayed persistent DSH log, not memory");
	assert.equal(requests.length, 3, "discovery and artifact GETs never call the provider");
	assert.deepEqual(await readFile(transcript), persistedApp, "download and discovery don't rewrite history");

	const alias = join(workspace, "fixture-alias.md");
	await link(file, alias);
	try {
		assert.equal((await output(request(downloadFor(id)), context(id))).status, 404, "even a valid artifact isn't served through a multiply-linked inode");
	} finally {
		await unlink(alias);
	}
	// Windows may not permit symlink creation on an otherwise suitable runner.
	if (process.platform !== "win32") {
		await rename(file, alias);
		try {
			await symlink(alias, file);
			assert.equal((await output(request(downloadFor(id)), context(id))).status, 404, "a final symlink is not an output file");
		} finally {
			await unlink(file).catch(() => undefined);
			await rename(alias, file);
		}
	}
	assert.deepEqual(await list(id), [item]);

	await writeFile(file, markdown.replace("Count", "Check"));
	assert.equal((await output(request(downloadFor(id)), context(id))).status, 404, "same-length changed file is not the declared bytes");
	assert.deepEqual(await list(id), []);
	await writeFile(file, markdown);

	await turn(id, "present-only", "Refer to the worksheet without writing a new file.");
	assert.equal(requests.length, 5);
	assert.deepEqual(await list(id), [], "a successful present of an existing file does not grant a classroom output");
	assert.equal((await output(request(downloadFor(id)), context(id))).status, 404);
	await turn(id, "reply-only", "A short reply, no file.");
	assert.equal(requests.length, 6);
	assert.deepEqual(await list(id), [], "assistant prose alone never produces a file card");
});
