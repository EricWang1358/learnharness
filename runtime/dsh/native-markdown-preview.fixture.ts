import assert from "node:assert/strict";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { SessionEventsPage, SessionPageRequest } from "@deepseek-ai/dsh-api-session-controller/types";
import type { WorkspaceFileBytes, WorkspaceFileText } from "@deepseek-ai/dsh-api-workspace-files/types";
import { brandString } from "@deepseek-ai/dsh-brand";
import { installConnection, type ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { PluginInventorySnapshot } from "@deepseek-ai/dsh-host-plugin-inventory/types";
import { readPluginInventory } from "@deepseek-ai/dsh-host-plugin-inventory";
import type { WebEntryUrl } from "@deepseek-ai/dsh-host-webserver";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { fileAddressFor } from "@deepseek-ai/dsh-util-workspace-path";
import { startHost } from "./host.ts";

const filename = "preview-worksheet.md";
const worksheet = "# Preview worksheet\n\nTwo plus two.\n合计：四。\n";
const response = "The worksheet is ready, but this reply is not its contents.";
const sessionId = brandString<SessionId>("native-markdown-preview-fixture");
let stage = "host";

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function provePreview() {
	const host = await startHost();
	try {
		stage = "committed-file";
		const lesson = await host.openLesson({
			sessionId, instructions: "This is a small synthetic classroom fixture.",
			model: { provider: "classroom", model: "tutor" },
		});
		assert.ok(await lesson.prompt({ text: "Write the exercise as one new Markdown file and present it.", inputId: "fixture-preview-turn" }) === response);

		stage = "browser-owner";
		const origin = host.ctx.webServer.getOrigin();
		const local = new URL(origin);
		assert.ok(local.protocol === "http:" && local.hostname === "127.0.0.1" && local.origin === origin && !!local.port);
		const entries: WebEntryUrl[] = [];
		host.ctx.emit(host.ctx.webServer, "webserver/entry-url", origin, entries);
		const entry = entries.find(item => item.open && new URL(item.url).origin === origin);
		assert.ok(entry);
		const bootstrap = new URL(entry.url);
		assert.ok(bootstrap.pathname === "/" && bootstrap.search && !bootstrap.username && !bootstrap.password && !bootstrap.hash);
		// This signed local handoff is held only by the fake owner's HTTP jar.
		const login = await fetch(bootstrap, { redirect: "manual", signal: AbortSignal.timeout(5000) });
		assert.ok(login.status === 303);
		const next = login.headers.get("location");
		assert.ok(next && new URL(next, bootstrap).href === new URL("/", origin).href);
		const cookies = login.headers.getSetCookie();
		assert.ok(cookies.length === 1);
		const cookie = cookies[0]!.split(";", 1)[0]!;
		assert.ok(cookie.includes("="));
		await login.body?.cancel();
		const page = await fetch(new URL("/", origin), { redirect: "error", headers: { Cookie: cookie }, signal: AbortSignal.timeout(5000) });
		assert.ok(page.ok && page.headers.get("content-type")?.startsWith("text/html"));
		await page.body?.cancel();

		const client = new Context();
		const permitted = new Set([
			"/api/pluginInventory/list", "/api/session/events", "/api/workspaceFiles/read", "/api/workspaceFiles/readBytes",
		]);
		installConnection(client, {
			location: { hostname: local.hostname }, interactions: "none",
			transport: {
				fetch(input, init) {
					const target = new URL(input, origin);
					assert.ok(target.origin === origin && permitted.has(target.pathname) && !target.search && !target.hash);
					const headers = new Headers(init.headers);
					headers.set("Cookie", cookie);
					headers.set("Origin", origin);
					return fetch(target, { ...init, headers, redirect: "error" });
				},
			},
		});
		const connection = Reflect.get(client, "connection") as ConnectionHandle;
		async function remote<T>(endpoint: string, args: object, signal?: AbortSignal) {
			const budget = signal ?? AbortSignal.timeout(5000);
			const result = await connection.rpc.call("/api", endpoint, { args }, budget).catch(error => {
				if (stage === "compiled-profile") stage += budget.aborted ? "-timeout" : "-transport";
				throw error;
			});
			if (!result.ok && stage === "compiled-profile") stage += budget.aborted ? "-timeout" : "-refused";
			assert.ok(result.ok, "expected an admitted native owner RPC");
			return { ok: true as const, value: result.value as T };
		}

		// Establish the actual mounted plugin identities on the host first.
		// Reading the stock locale resources cold is significant on NTFS.
		// This scan is part of the overall fixture deadline. The separate
		// client RPC keeps its five-second limit and must name the same entries.
		stage = "compiled-profile-host";
		const packages = host.ctx.get("pluginPackages");
		assert.ok(packages);
		const mounted = await readPluginInventory(host.ctx, (name, base) => packages.metaOf(name, base));
		stage = "compiled-profile";
		const inventory = (await remote<PluginInventorySnapshot>("pluginInventory/list", {})).value;
		for (const [phase, moduleName] of [
			["deliverables", "@deepseek-ai/dsh-client-ui-deliverables"],
			["documentpreview", "@deepseek-ai/dsh-client-ui-sidebar-documentpreview"],
			["workspace-files", "@deepseek-ai/dsh-api-workspace-files"],
		] as const) {
			stage = "compiled-profile-" + phase;
			const activeIds = (source: PluginInventorySnapshot) => source.entries.filter(entry =>
				entry.moduleName === moduleName && entry.enabled && entry.fiberPhase === "active"
			).map(entry => entry.entryId).sort();
			const ids = activeIds(mounted);
			assert.ok(ids.length > 0, "the ordinary Web composition loaded the plugin");
			assert.deepEqual(activeIds(inventory), ids, "the official RPC reports the same active host plugins");
		}

		stage = "native-session-receipt";
		const request: SessionPageRequest = { address: { kind: "session", sessionId }, maxMessages: 32 };
		const events = (await remote<SessionEventsPage>("session/events", { request })).value.records.map(entry => entry.event);
		const delivery = events.find(event => event.type === "deliverables/presented");
		const presented = object(delivery?.data);
		const files = presented?.files;
		assert.ok(delivery && Array.isArray(files) && files.length === 1);
		const path = object(files[0])?.path;
		assert.ok(typeof path === "string" && path === join(process.cwd(), filename));
		const turn = presented?.turn;
		const presentCall = events.find(event => event.type === "tool/call" && object(event.data)?.turn === turn &&
			object(event.data)?.name === "present" && object(event.data)?.callId === presented?.callId);
		assert.ok(presentCall && presentCall.seq < delivery.seq);
		const write = events.find(event => event.type === "tool/call" && object(event.data)?.turn === turn &&
			object(event.data)?.name === "write" && event.seq < presentCall.seq);
		assert.ok(write);
		const written = events.find(event => event.type === "tool/result" && event.seq < presentCall.seq &&
			object(event.data)?.turn === turn && Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.includes(write.seq) &&
			object(object(event.data)?.message)?.isError !== true &&
			object(object(event.data)?.meta)?.operation === "create" && object(object(event.data)?.meta)?.path === path);
		assert.ok(written);
		const presentResult = events.find(event => event.type === "tool/result" && object(event.data)?.turn === turn &&
			Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.includes(presentCall.seq) &&
			object(object(event.data)?.message)?.isError !== true);
		assert.ok(presentResult);
		const complete = events.find(event => event.type === "turn/end" && object(event.data)?.turn === turn &&
			object(object(event.data)?.reason)?.kind === "completed");
		assert.ok(complete && complete.seq > delivery.seq);

		stage = "native-preview-page";
		const { createReadPage, hostFileOf } = await import(new URL("./sidebar-rpc.fixture.ts", import.meta.url).href) as
			typeof import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/rpc.ts");
		// Same address projection as Chat.openFile; use the actual Sidebar
		// adapter and the same generated Host method the browser page calls.
		// This does not invoke the OS file opener or mount a browser.
		const file = hostFileOf(fileAddressFor(sessionId, undefined, path));
		const addressed = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
		assert.ok(file.sessionId === sessionId && file.path === addressed);
		const readPage = createReadPage({
			workspaceFiles: {
				read(workspaceFileScopeId, path, range, signal) {
					return remote<WorkspaceFileText>("workspaceFiles/read", { workspaceFileScopeId, path, range }, signal);
				},
			},
		});
		const preview = await readPage(file.sessionId, file.path, 1, AbortSignal.timeout(5000));
		assert.ok(preview.ok && preview.value.eof && preview.value.offset === 1 &&
			preview.value.text === worksheet.trimEnd() && preview.value.bytes === Buffer.byteLength(worksheet));

		stage = "native-file-bytes";
		const bytes = (await remote<WorkspaceFileBytes<Uint8Array>>("workspaceFiles/readBytes", {
			workspaceFileScopeId: file.sessionId, path: file.path, options: { range: { length: 256 } },
		})).value;
		assert.ok(bytes.eof && bytes.offset === 0 && bytes.data instanceof Uint8Array &&
			Buffer.from(bytes.data).equals(Buffer.from(worksheet)));
	} finally {
		await host.close();
	}
}

try {
	await provePreview();
	console.log("native-markdown-preview=verified");
} catch {
	console.error("native-markdown-preview=failed:" + stage);
	process.exitCode = 1;
}
