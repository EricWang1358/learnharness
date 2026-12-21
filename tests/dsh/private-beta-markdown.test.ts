import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import { tutorFixture } from "./upstream.ts";

const childMode = "--private-beta-markdown-fixture";
const name = "addition-notes.md";
const markdown = "# Addition notes\n\nTwo pairs make four.\n<em>Literal markup</em>\n";
const present = { name: "present", input: { files: [{ path: name }] } };
let phase = "app-start";

if (process.argv[2] === childMode) {
	try {
		await runChild();
		process.send?.({ witness: "owned-markdown-metadata" });
	} catch {
		process.send?.({ failed: phase });
		process.exitCode = 1;
	} finally {
		process.disconnect?.();
	}
} else {
	test("the same owned Beta course displays only its exact saved Markdown on request", { timeout: 85_000 }, async t => {
		const { home, env, requests } = await tutorFixture(t, n => {
			if (n === 1) return { name: "write", input: { file_path: name, content: markdown } };
			if (n === 2 || n === 4) return present;
			return "The file " + name + " is mentioned in the reply, which is not a Markdown artifact.";
		});
		const profile = join(home, "LearnHarness DSH Beta");
		const data = join(profile, "data");
		const dsh = join(data, "dsh", "home");
		const runtime = join(home, "resources", "server", "dsh");
		const node = join(runtime, process.platform === "win32" ? "node.exe" : "node");
		for (const path of [dsh, runtime]) await mkdir(path, { recursive: true });
		await writeFile(join(profile, ".learnharness-dsh-private-beta-v1"), "windows-private-dsh-beta-v1\n", { flag: "wx", mode: 0o600 });
		const config = await readFile(join(home, "cordis.patch.yml"), "utf8");
		await writeFile(join(dsh, "cordis.patch.yml"), config.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
		const source = resolve(import.meta.dirname, "../../runtime/dsh");
		for (const file of DSH_RUNTIME_FILES) await copyFile(join(source, file), join(runtime, file));
		await symlink(await realpath(join(source, "node_modules")), join(runtime, "node_modules"), process.platform === "win32" ? "junction" : "dir");
		await copyFile(process.execPath, node);
		const origin = new URL("http://127.0.0.1:47654");
		const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
		const child = fork(import.meta.filename, [childMode], {
			cwd: home, execArgv: ["--import", loader],
			env: {
				...env, NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1",
				LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: randomBytes(32).toString("hex"),
				HOSTNAME: origin.hostname, PORT: origin.port, __NEXT_PRIVATE_ORIGIN: origin.origin,
				LH_DATA_DIR: data, LH_AUTH_FILE: join(profile, "auth.json"),
				TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../tsconfig.json"),
				LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: node, DSH_HOME: dsh, OPENROUTER_API_KEY: "fixture-router",
				APPDATA: home, LOCALAPPDATA: home,
			},
			stdio: ["ignore", "ignore", "ignore", "ipc"], signal: t.signal,
		});
		let witness: { witness?: unknown; failed?: unknown } | undefined;
		child.on("message", message => { witness = message as typeof witness; });
		const [code] = await once(child, "close");
		const failed = typeof witness?.failed === "string" &&
			/^(app-start|native-selection|authorized-turn|receipt|snapshot|component|component-dom|past-turn|peer-closed)$/.test(witness.failed) ? witness.failed : "child-unavailable";
		assert.ok(code === 0 && witness?.witness === "owned-markdown-metadata", "Private Markdown fixture failed at " + failed);
		assert.equal(requests.length, 6, "metadata and rendering make no model calls");
		assert.ok(requests.every(request => request.model === "tutor"));
		assert.ok(requests[0]?.tools.some(tool => tool.function.name === "write"));
		assert.ok(requests[1]?.tools.some(tool => tool.function.name === "present"));
	});
}

async function runChild() {
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: load } = await import("../../app/api/chats/[id]/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: classroomBytes } = await import("../../app/api/chats/[id]/dsh-markdown/route.ts");
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	const { privateDshBetaApiAllowed } = await import("../../src/server/private-dsh-beta.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { SessionModel } = await import("../../components/session-core.ts");
	const { ClassroomMarkdownOutput } = await import("../../components/dsh-markdown-output.tsx");
	phase = "native-selection";
	// Use the staged, locked DSH service and the same synthetic profile the
	// app worker will open. The app-wide Strong slot must remain empty.
	const nativePath = pathToFileURL(join(process.env.LH_DSH_RUNTIME_DIR!, "host.ts")).href;
	const { startHost } = await import(nativePath) as typeof import("../../runtime/dsh/host.ts");
	const native = await startHost();
	try {
		const picker = native.ctx.get("agentDefaultModel");
		assert.ok(picker);
		await picker.saveSelection({ provider: "classroom", model: "tutor" });
	} finally { await native.close(); }
	assert.equal(settingsStore.readSettings(), null);

	const base = new URL(process.env.__NEXT_PRIVATE_ORIGIN!);
	const request = (path: string, body?: unknown, trusted = true) => new Request(new URL(path, base), {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		headers: {
			Host: base.host, Origin: base.origin, "Sec-Fetch-Site": "same-origin",
			...(trusted && { "x-learnharness-desktop": process.env.LH_DESKTOP_API_SECRET! }),
		},
	});
	const path = (id: string) => "/api/chats/" + id;
	const params = (id: string) => ({ params: Promise.resolve({ id }) });
	async function newCourse(title: string) {
		const response = await create(request("/api/chats", { title }));
		assert.equal(response.status, 200);
		const body = await response.json() as { id: string };
		assert.match(body.id, /^chat_[a-z0-9]+_[a-f0-9]{8}$/);
		return body.id;
	}
	async function turn(id: string, requestId: string, text: string) {
		const ack = await send(request("/api/chat", { chatId: id, input: { type: "text", requestId, text } }));
		assert.equal(ack.status, 200);
		const response = await stream(request(path(id) + "/stream"), params(id));
		assert.equal(response.status, 200);
		const wire = await response.text();
		assert.match(wire, /\[DONE\]/);
		assert.doesNotMatch(wire, /"type":"error"/);
	}
	async function read(id: string) {
		const response = await load(request(path(id)), params(id));
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		return await response.json();
	}
	try {
		phase = "authorized-turn";
		const id = await newCourse("Addition lesson");
		const other = await newCourse("Other lesson");
		assert.deepEqual(chatStore.getChat(id)?.settings?.model, { provider: "classroom", id: "tutor" });
		assert.equal(settingsStore.readSettings(), null);
		const unowned = chatStore.createChat("Unowned fixture").id;
		assert.equal((await read(id)).managedMarkdown, null);
		assert.equal((await load(request(path(id), undefined, false), params(id))).status, 403);
		assert.equal((await load(request(path(unowned)), params(unowned))).status, 404);
		const pending = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let hold = false;
		let recordReads = 0;
		const state = new SessionModel({
			chatId: id, initialMessages: [],
			async fetch(input, options) {
				if (input === "/api/chat") {
					assert.equal(options?.method, "POST");
					assert.equal(typeof options.body, "string");
					return send(request("/api/chat", JSON.parse(options.body as string)));
				}
				if (input === path(id) + "/stream") return stream(request(input), params(id));
				assert.equal(input, path(id), "only the existing owned course GET may fetch");
				recordReads++;
				const response = await load(request(path(id)), params(id));
				if (hold) {
					hold = false;
					started.resolve();
					await pending.promise;
				}
				return response;
			},
		});
		assert.equal(await state.send({ type: "text", text: "Write a Markdown file and present it." }), true);
		assert.equal(state.status, "ready");
		assert.ok(recordReads >= 1, "the real POST/SSE model makes a canonical adoption");
		const initialReads = recordReads;
		const prior = chatStore.getChat(id)?.messages.at(-1)?.id;
		assert.ok(prior);
		const save = { type: "save-markdown", requestId: "no-qa-fallback", courseId: id, replyId: prior };
		assert.equal((await send(request("/api/chat", { chatId: id, input: save }))).status, 409,
			"the unprotected QA profile never receives a product save grant");
		assert.equal(chatStore.getChat(id)?.messages.at(-1)?.id, prior);

		phase = "receipt";
		const recordPath = join(process.env.LH_DATA_DIR!, "chats", id + ".json");
		const committed = await readFile(recordPath);
		const { managedMarkdown: receipt } = await read(id);
		assert.deepEqual(Object.keys(receipt).sort(), ["id", "name", "view"]);
		assert.match(receipt.id, /^[a-f0-9]{64}$/);
		assert.equal(receipt.name, name);
		assert.equal(receipt.view, "managed-dsh");
		assert.deepEqual((await read(id)).managedMarkdown, receipt);
		assert.equal((await read(other)).managedMarkdown, null);
		const stats = await load(request(path(id) + "?view=stats"), params(id));
		assert.equal(stats.status, 200);
		assert.equal(Object.hasOwn(await stats.json(), "managedMarkdown"), false);
		const deniedBytes = request(path(id) + "/dsh-markdown?output=" + receipt.id);
		assert.equal(privateDshBetaApiAllowed(deniedBytes), false);
		assert.equal((await classroomBytes(deniedBytes, params(id))).status, 403);
		assert.deepEqual(await readFile(recordPath), committed, "metadata does not rewrite the persisted course");
		const saved = (courseId: string, output: string = receipt.id) => path(courseId) + "?view=markdown&output=" + output;
		const snapshot = () => load(request(saved(id)), params(id));
		assert.equal((await load(request(saved(id), undefined, false), params(id))).status, 403);
		assert.equal((await load(request(saved(other)), params(other))).status, 404);
		assert.equal((await load(request(saved(id, "0".repeat(64))), params(id))).status, 404);
		for (const query of [
			"?view=markdown", "?output=" + receipt.id + "&view=markdown",
			"?view=markdown&output=" + receipt.id + "&output=" + receipt.id,
			"?view=Markdown&output=" + receipt.id, "?view=markdown&output=%61" + receipt.id.slice(1),
		]) assert.equal(privateDshBetaApiAllowed(request(path(id) + query)), false);
		assert.equal(privateDshBetaApiAllowed(request(saved(id), {})), false);
		assert.equal(privateDshBetaApiAllowed(request(path(id) + "/stream?view=markdown&output=" + receipt.id)), false);
		const birth = Date.parse(chatStore.getChat(id)!.createdAt);
		const owner = join(process.env.LH_DATA_DIR!, "private-dsh-beta-courses", id + "." + birth + ".owner");
		await rename(owner, owner + ".held");
		try {
			assert.equal((await load(request(path(id)), params(id))).status, 404);
			assert.equal((await snapshot()).status, 404);
		} finally { await rename(owner + ".held", owner); }

		phase = "snapshot";
		const file = join(process.env.LH_DATA_DIR!, "dsh", "workspace", name);
		assert.equal(await readFile(file, "utf8"), markdown, "the original native tool wrote an actual file");
		await rename(file, file + ".held");
		try {
			const response = await snapshot();
			assert.equal(response.status, 200);
			assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8");
			assert.equal(response.headers.get("x-content-type-options"), "nosniff");
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.equal(await response.text(), markdown, "the saved write is available without reading the current file");
		} finally { await rename(file + ".held", file); }
		assert.deepEqual(await readFile(recordPath), committed, "the saved note lookup does not modify the course");

		phase = "component";
		function render(replyId: string) {
			const html = renderToStaticMarkup(createElement(ClassroomMarkdownOutput, {
				chatId: id, replyId, managedDshBeta: true, managedMarkdown: state.getState().managedMarkdown,
			}));
			return parseHTML("<main>" + html + "</main>").document.querySelector("main")!;
		}
		assert.equal(render("no-saved-turn").textContent, "");
		const loaded = state.getState().managedMarkdown;
		assert.ok(loaded);
		assert.deepEqual(loaded.receipt, receipt);
		const section = render(loaded.replyId);
		assert.match(section.textContent ?? "", /addition-notes\.md/);
		assert.equal(section.querySelector("button")?.textContent, "View Markdown");
		assert.equal(section.querySelector("a, pre, iframe, object, script"), null);
		assert.equal(render("other-saved-turn").textContent, "");
		assert.equal(recordReads, initialReads, "the view performs no additional read or IPC until clicked");
		phase = "component-dom";
		await exerciseViewer(createElement(ClassroomMarkdownOutput, {
			chatId: id, replyId: loaded.replyId, managedDshBeta: true, managedMarkdown: loaded,
		}), createElement(ClassroomMarkdownOutput, {
			chatId: other, replyId: "unrelated", managedDshBeta: true,
		}), saved(id), snapshot);

		phase = "past-turn";
		hold = true;
		const past = state.readRecord();
		await started.promise;
		try {
			await turn(id, "present-only", "Present the existing file without rewriting it.");
			assert.equal((await state.readRecord())?.managedMarkdown, null);
		} finally {
			pending.resolve();
		}
		assert.equal(await past, undefined, "older authenticated snapshots cannot restore the card");
		assert.equal(render(loaded.replyId).textContent, "");
		assert.equal((await snapshot()).status, 404, "an ID for a previous successful turn never reopens");
		await turn(id, "reply-only", "Just mention the name without using any tool.");
		assert.equal((await read(id)).managedMarkdown, null);
		assert.equal(recordReads, initialReads + 2, "the view makes no additional reads while canonical snapshots reconcile");

		phase = "peer-closed";
		await shutdownDshRuntime();
		assert.equal((await read(id)).managedMarkdown, null, "a metadata read does not reopen the DSH peer");
		assert.equal((await snapshot()).status, 404, "an old snapshot does not reopen the DSH peer");
	} finally {
		await shutdownDshRuntime();
	}
}

async function exerciseViewer(
	card: ReturnType<typeof createElement>, other: ReturnType<typeof createElement>, path: string, snapshot: () => Promise<Response>,
) {
	const { window, document } = parseHTML('<!doctype html><html><body><main id="mount"></main></body></html>');
	const keep = Promise.withResolvers<void>();
	let delayed: AbortSignal | null | undefined;
	let mode: "invalid" | "oversized" | "hold" | undefined;
	let copied: string | undefined;
	const requested: string[] = [];
	const browser = {
		window, document, HTMLElement: window.HTMLElement, Element: window.Element,
		navigator: { userAgent: "Synthesized browser", clipboard: { async writeText(text: string) { copied = text; } } },
		async fetch(input: RequestInfo | URL, options?: RequestInit) {
			assert.equal(input, path);
			assert.equal(options?.credentials, "same-origin");
			assert.equal(options?.redirect, "error");
			requested.push(path);
			const res = await snapshot();
			const next = mode;
			mode = undefined;
			if (next === "invalid") return new Response(Uint8Array.of(0xff), { headers: res.headers });
			if (next === "oversized") return new Response("x".repeat(32 * 1024 + 1), { headers: res.headers });
			if (next === "hold") {
				delayed = options?.signal;
				await keep.promise;
			}
			return res;
		},
	};
	const originals = new Map(Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(browser)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	const { createRoot } = await import("react-dom/client");
	const { flushSync } = await import("react-dom");
	const mount = document.querySelector("#mount")!;
	const root = createRoot(mount);
	const render = (body: ReturnType<typeof createElement>) => flushSync(() => root.render(body));
	async function click(label: string) {
		const button = Array.from(mount.querySelectorAll("button")).find(item => item.textContent === label);
		assert.ok(button);
		flushSync(() => { button.dispatchEvent(new window.Event("click", { bubbles: true })); });
		await wait(0);
	}
	async function until(check: () => boolean) {
		for (let i = 0; i < 100 && !check(); i++) await wait(10);
		assert.ok(check(), "the expected saved-note state became visible");
	}
	try {
		await render(card);
		assert.equal(requested.length, 0);
		await click("View Markdown");
		await until(() => mount.querySelector("pre")?.textContent === markdown);
		assert.equal(mount.querySelector("pre em, a, iframe, script"), null, "Markdown is only a selectable text node");
		assert.deepEqual(requested, [path]);
		assert.equal(copied, undefined);
		await click("Copy Markdown");
		assert.equal(copied, markdown);
		await click("Hide Markdown");
		assert.equal(mount.querySelector("pre"), null);

		for (const bad of ["invalid", "oversized"] as const) {
			mode = bad;
			await click("View Markdown");
			await until(() => mount.querySelector('[role="status"]')?.textContent?.includes("no longer available") === true);
			assert.equal(mount.querySelector("pre"), null);
		}

		mode = "hold";
		await click("View Markdown");
		await until(() => delayed !== undefined);
		await render(other);
		assert.equal(delayed?.aborted, true);
		keep.resolve();
		await wait(20);
		assert.equal(mount.textContent, "");
	} finally {
		keep.resolve();
		flushSync(() => root.unmount());
		for (const [key, property] of originals) {
			if (property) Object.defineProperty(globalThis, key, property);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

async function withLocaleViewer(language: "en" | "zh", managed: boolean, run: (ui: {
	button: (index?: number) => HTMLButtonElement;
	click: (index?: number) => Promise<void>;
	status: () => string | null | undefined;
	endRead: () => Promise<void>;
	delayRead: () => void;
	copyFailure: () => void;
	copied: () => string | undefined;
}) => Promise<void>) {
	const id = "a".repeat(64);
	const fixtureName = "notes.md";
	const text = "# Example\n";
	const { window, document } = parseHTML('<!doctype html><html><body><main></main></body></html>');
	let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	let denied = false;
	let clipboard: string | undefined;
	const globals = {
		window, document, HTMLElement: window.HTMLElement, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true,
		navigator: { userAgent: "Synthesized browser", clipboard: { async writeText(value: string) {
			if (denied) throw new DOMException("Clipboard unavailable", "NotAllowedError");
			clipboard = value;
		} } },
		async fetch(input: string) {
			const path = new URL(input, "http://localhost");
			assert.equal(path.pathname, managed ? "/api/chats/course" : "/api/chats/course/dsh-markdown");
			if (!path.searchParams.has("output")) return Response.json({ outputs: [{ id, name: fixtureName, size: text.length }] });
			assert.equal(path.searchParams.get("output"), id);
			if (pending) await pending.promise;
			return new Response(text, { headers: { "Content-Type": "text/markdown" } });
		},
	};
	const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const host = document.querySelector("main")!;
	const { createRoot } = await import("react-dom/client");
	const { ClassroomMarkdownOutput } = await import("../../components/dsh-markdown-output.tsx");
	const { LanguageProvider } = await import("../../components/ui-language.tsx");
	const root = createRoot(host);
	const button = (index = 0) => {
		const button = host.querySelectorAll<HTMLButtonElement>("button")[index];
		assert.ok(button);
		return button;
	};
	try {
		await act(async () => root.render(createElement(LanguageProvider, { initial: language, children: createElement(ClassroomMarkdownOutput, {
			chatId: "course", replyId: "reply", managedDshBeta: managed,
			managedMarkdown: managed ? { replyId: "reply", receipt: { view: "managed-dsh", id, name: fixtureName } } : undefined,
		}) })));
		await run({
			button,
			click: async index => { await act(async () => { button(index).dispatchEvent(new window.Event("click", { bubbles: true })); }); },
			status: () => host.querySelector('[role="status"]')?.textContent,
			delayRead: () => { pending = Promise.withResolvers<void>(); },
			endRead: async () => { await act(async () => { pending?.resolve(); pending = undefined; }); },
			copyFailure: () => { denied = true; },
			copied: () => clipboard,
		});
	} finally {
		pending?.resolve();
		await act(async () => root.unmount());
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

if (process.argv[2] !== childMode) {
	for (const managed of [false, true]) {
		for (const [language, show, cancel, hide] of [
			["en", "View Markdown", "Cancel preview", "Hide Markdown"],
			["zh", "查看 Markdown", "取消预览", "隐藏 Markdown"],
		] as const) {
			test(`classroom Markdown locale: the ${managed ? "managed" : "ordinary"} Markdown preview follows ${language}`, () =>
				withLocaleViewer(language, managed, async ui => {
					assert.equal(ui.button().textContent, show);
					ui.delayRead();
					await ui.click();
					assert.equal(ui.button().textContent, cancel);
					await ui.click();
					assert.equal(ui.button().textContent, show);
					await ui.endRead();
					await ui.click();
					assert.equal(ui.button().textContent, hide);
					await ui.click();
					assert.equal(ui.button().textContent, show);
				}));
		}
	}

	test("classroom Markdown locale: saved copy announces localized success and failure without changing copied text", () =>
		withLocaleViewer("zh", true, async ui => {
			await ui.click();
			assert.equal(ui.button(1).textContent, "复制 Markdown");
			await ui.click(1);
			assert.equal(ui.copied(), "# Example\n");
			assert.equal(ui.status(), "Markdown 已复制。");
			ui.copyFailure();
			await ui.click(1);
			assert.equal(ui.status(), "复制失败，请选中文字手动复制。");
		}));
}
