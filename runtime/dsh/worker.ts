import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-workspace";
import type { WebEntryUrl } from "@deepseek-ai/dsh-host-webserver";
import type { DshModel, FromApplication, FromHost, LessonSpec, StreamUpdate, TeachingResult } from "../../src/core/contracts/dsh-classroom.ts";
import { ManagedCheckpoints } from "./managed-checkpoints.ts";
import type { ManagedRun } from "./managed-agent.ts";
import { ClassroomModelError, startHost } from "./host.ts";
import { providerSettings } from "./providers.ts";
import { syncEfforts } from "./model-efforts.ts";
import { permissionCatalog, updateDefaultPermission, WorkspaceBridge } from "./workspace.ts";
import { readExplicitDefaultModel } from "./default-model.ts";
import { randomUUID } from "node:crypto";
import type { AskUserQuestionAnswer } from "@deepseek-ai/dsh-user-questions";

if (!process.send) throw new Error("DSH classroom requires a private IPC channel");
const privatePractice = process.env.LH_DSH_PRIVATE_PRACTICE === "1";
const privateBeta = !privatePractice && process.env.LH_DSH_PRIVATE_BETA_DEFAULT === "1";
const courseTools = process.env.LH_DSH_PRIVATE_BETA_COURSE_TOOLS;
if (courseTools !== undefined && (courseTools !== "1" || !privateBeta || privatePractice)) {
	throw new Error("Invalid private classroom tools mode");
}
if (privatePractice || courseTools === "1") process.umask(0o077);
const productRequested = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
if (productRequested && (process.platform !== "win32" || process.arch !== "x64" ||
	process.env.NODE_ENV !== "production" || !privateBeta || courseTools !== "1")) {
	throw new Error("Invalid Windows product classroom");
}
// A fixed, separately packaged entry. There is no IPC operation for
// installing a writer, supplying a profile or selecting a native module.
const product = productRequested ? await (await import("./windows-product.ts")).prepareWindowsProduct() : undefined;
const workspaceBridge = !privatePractice && !privateBeta && !product && process.env.LH_DSH_DESKTOP_PROVIDERS === "1"
	? new WorkspaceBridge(event => send({ type: "workspace-event", id: 0, event }),
		() => send({ type: "catalog-changed", id: 0 })) : undefined;
const host = startHost(privatePractice ? undefined
	: (sessionId, busy, result) => send({ type: "native-turn", sessionId, busy, result }), privatePractice, privateBeta, courseTools === "1",
	product?.binding, workspaceBridge);
let editing: { id: number; controller: AbortController } | undefined;
type ActiveLesson = Awaited<ReturnType<Awaited<typeof host>["openLesson"]>>;
const lessons = new Map<string, ActiveLesson>();
const calls = new Map<number, PromiseWithResolvers<TeachingResult>>();
const generations = new Map<number, AbortController>();
const managed = new Map<number, ManagedRun>();
const checkpoints = new ManagedCheckpoints();
let nextCall = 0;
let privateBetaEntryRequest: number | undefined;
const clarifications = new Map<string, { sessionId: string; resolve: (answer: AskUserQuestionAnswer) => void; abort: () => void }>();
let answererReady = false;

function send(message: FromHost) {
	if (process.connected) process.send!(message);
}

function modelSelection(model: LessonSpec["model"]) {
	return { ...model, reasoningEffort: model.reasoningEffort ? ReasoningEffortId(model.reasoningEffort) : undefined };
}

async function execute(sessionId: string, name: string, callId: string, input: unknown, signal: AbortSignal) {
	signal.throwIfAborted();
	if (!process.connected) throw new Error("Classroom disconnected");
	const id = ++nextCall;
	const pending = Promise.withResolvers<TeachingResult>();
	calls.set(id, pending);
	const cancel = () => send({ type: "abort", id });
	signal.addEventListener("abort", cancel, { once: true });
	try {
		send({ type: "execute", id, sessionId, name, callId, input });
		return await pending.promise;
	} finally {
		signal.removeEventListener("abort", cancel);
		calls.delete(id);
	}
}

async function receive(message: FromApplication) {
	const { id, type } = message;
	if (type === "approval-answer") {
		const ok = workspaceBridge?.answer(message.sessionId, message.requestId, message.allow) ?? false;
		return send({ id, type, ok });
	}
	if (type === "permissions" || type === "default-permission") {
		if (!workspaceBridge) throw new Error("Workspace permissions unavailable");
		const { ctx } = await host;
		if (type === "permissions") return send({ id, type, catalog: permissionCatalog(ctx) });
		return send({ id, type, ok: await updateDefaultPermission(ctx, message.value) });
	}
	if (type === "clarification-answer") {
		const pending = clarifications.get(message.requestId);
		if (pending?.sessionId === message.sessionId) pending.resolve({ answers: message.answers });
		return;
	}
	if (type === "cancel-product-select") {
		if (editing?.id === id) editing.controller.abort();
		return;
	}
	if (type === "product-choices" || type === "product-select") {
		const error = "DSH profile selection unavailable";
		if (!product || editing || !Number.isSafeInteger(id) || id <= 0) return send({ type: "error", id, error });
		const controller = new AbortController();
		editing = { id, controller };
		try {
			const { ctx } = await host;
			if (controller.signal.aborted || !process.connected) return;
			if (type === "product-choices") send({ type, id, choices: await product.choices(ctx) });
			else send({ type, id, selection: await product.select(ctx, message.choice, controller.signal) });
		} catch { send({ type: "error", id, error }); }
		finally { editing = undefined; }
		return;
	}
	if (type === "cancel-private-beta-desktop-entry") {
		if (privateBetaEntryRequest === id) privateBetaEntryRequest = undefined;
		return;
	}
	if (type === "private-beta-desktop-entry") {
		const error = "Native DSH entry unavailable";
		if (!privateBeta || courseTools === "1" || privateBetaEntryRequest !== undefined || !Number.isSafeInteger(id) || id <= 0) {
			send({ type: "error", id, error });
			return;
		}
		privateBetaEntryRequest = id;
		try {
			const { ctx } = await host;
			if (!process.connected || privateBetaEntryRequest !== id) return;
			const web = ctx.get("webServer");
			const port = web?.port;
			if (!web || web.host !== "127.0.0.1" || web.protocol !== "http:" ||
				port === undefined || !Number.isInteger(port) || port < 1024 || port > 65_535) throw new Error(error);
			const origin = web.getOrigin();
			if (origin !== `http://127.0.0.1:${port}`) throw new Error(error);
			const entries: WebEntryUrl[] = [];
			ctx.emit(web, "webserver/entry-url", origin, entries);
			const [entry] = entries;
			// Locked Token plugin publishes exactly one authenticated root. The
			// process token is repeatable; do not issue or persist another one.
			const root = origin + "/?token=";
			const token = typeof entry?.url === "string" && entry.url.startsWith(root) ? entry.url.slice(root.length) : "";
			if (entries.length !== 1 || entry?.open !== true || !/^[A-Za-z0-9_-]{43}$/u.test(token) ||
				Buffer.from(token, "base64url").toString("base64url") !== token) throw new Error(error);
			send({ type, id, entry: { origin, entryUrl: entry.url } });
		} catch {
			// SDK exceptions may carry launch details. Never forward them.
			if (process.connected && privateBetaEntryRequest === id) send({ type: "error", id, error });
		} finally {
			if (privateBetaEntryRequest === id) privateBetaEntryRequest = undefined;
		}
		return;
	}
	if (privatePractice && type !== "open" && type !== "prompt" && type !== "cancel" && type !== "release" &&
		type !== "tool-result" && type !== "tool-error") throw new Error("Unavailable in private DSH practice");
	if (type === "tool-result") {
		calls.get(id)?.resolve(message.result);
		return;
	}
	if (type === "tool-error") {
		calls.get(id)?.reject(new Error(message.error));
		return;
	}
	if (type === "cancel-generation") {
		generations.get(id)?.abort();
		return;
	}
	if (type === "generate") {
		const controller = new AbortController();
		generations.set(id, controller);
		try {
			const { model, ...input } = message.input;
			const delta = (text: string) => send({ type: "stream", id, event: { type: "text", attempt: String(id), text } });
			const result = await (await host).generate(input, modelSelection(model), controller.signal, delta);
			send({ type: "generated", id, result });
		} finally {
			generations.delete(id);
		}
		return;
	}
	if (type === "plugin-stream") {
		const controller = new AbortController();
		generations.set(id, controller);
		try {
			for await (const event of (await host).pluginStream({ ...message.input, signal: controller.signal }, modelSelection(message.input))) {
				send({ type, id, event });
			}
		} finally {
			generations.delete(id);
		}
		return;
	}
	if (type === "managed-agent") {
		const controller = new AbortController();
		generations.set(id, controller);
		const run: ManagedRun = {
			signal: controller.signal, waiting: new Map(),
			async emit(event) {
				controller.signal.throwIfAborted();
				if (!process.connected) throw new Error("Classroom disconnected");
				if (event.kind === "tool-start") return send({ type: "managed-event", id, event });
				const checkpoint = checkpoints.open(id, controller.signal);
				try {
					send({ type: "managed-event", id, event, checkpoint: checkpoint.token });
					await checkpoint.confirmed;
				} finally {
					checkpoint.dispose();
				}
			},
		};
		managed.set(id, run);
		try {
			const usage = await (await host).managedAgent(message.input, modelSelection(message.input), run);
			send({ type: "managed-done", id, usage });
		} finally {
			managed.delete(id);
			generations.delete(id);
		}
		return;
	}
	if (type === "managed-committed") {
		checkpoints.acknowledge(id, message.checkpoint);
		return;
	}
	if (type === "managed-tool-result") {
		managed.get(id)?.waiting.get(message.callId)?.resolve(message.result);
		return;
	}
	if (type === "note-receipt") {
		const receipt = await (await host).readNoteReceipt(message.taskId).catch(() => undefined);
		send({ type, id, receipt });
		return;
	}
	if (type === "markdown-output") {
		try {
			const output = await (await host).readMarkdownOutput(message.lookup);
			send({ type, id, output });
		} catch {
			// No artifact pathname, content or upstream filesystem error is diagnostic output.
			send({ type: "error", id, error: "Markdown output unavailable" });
		}
		return;
	}
	const { openLesson, ctx, reserveLegacy, discardLegacy, commitLegacy, recoverLegacy } = await host;
	if (type === "reserve-legacy") {
		await reserveLegacy(message.reservation, modelSelection(message.model));
		send({ type: "legacy-ack", id });
		return;
	}
	if (type === "discard-legacy" || type === "finish-legacy") {
		const owner = message.reservation;
		if (type === "discard-legacy") await discardLegacy(owner);
		else {
			const active = lessons.get(owner.sessionId);
			if (!active) throw new Error("Lesson is not active");
			active.finishLegacy(owner);
		}
		send({ type: "legacy-ack", id });
		return;
	}
	if (type === "recover-legacy") {
		send({ type: "result", id, result: await recoverLegacy(message.sessionId, message.inputId, message.sourceHash) });
		return;
	}
	if (type === "private-beta-default") {
		if (!privateBeta) throw new Error("DSH profile selection unavailable");
		send({ type, id, selection: product ? await product.defaultModel(ctx) : readExplicitDefaultModel(ctx) });
		return;
	}
	if (type === "desktop-entry") {
		if (workspaceBridge || courseTools === "1") throw new Error("Native DSH entry unavailable");
		if (process.env.LH_DSH_NATIVE_WORKSPACE === "1" && !privateBeta && !privatePractice &&
			(message.uiLanguage === "zh" || message.uiLanguage === "en")) {
			const locale = ctx.settingsController.describe().namespaces.find(item => item.ns === "locale");
			if (locale) await ctx.settingsController.mutate("locale", [
				{ op: "set", path: ["preference"], value: message.uiLanguage },
			], locale.revision);
		}
		// Register a folder already selected through the app's trusted picker.
		// Native sessions keep their own registry, prompt and lifecycle.
		if (message.workspaceRoot && process.env.LH_DSH_NATIVE_WORKSPACE === "1" && !privateBeta && !privatePractice) {
			await ctx.workspaceRegistry.create(message.workspaceRoot);
		}
		const origin = ctx.webServer.getOrigin();
		const entries: WebEntryUrl[] = [];
		ctx.emit(ctx.webServer, "webserver/entry-url", origin, entries);
		const entry = entries.find(item => item.open && new URL(item.url).origin === origin);
		if (!entry) throw new Error("DSH client unavailable");
		send({ type, id, url: entry.url });
		return;
	}
	if (type === "providers") {
		try {
			if (privateBeta || privatePractice || product || process.env.LH_DSH_DESKTOP_PROVIDERS !== "1") throw new Error();
			send({ type, id, panel: await providerSettings(ctx, message.edit) });
		} catch {
			send({ type: "error", id, error: "Could not update DSH providers. Refresh your provider list and try again." });
		}
		return;
	}
	if (type === "catalog") {
		syncEfforts(ctx);
		const models: DshModel[] = [];
		for (const { id: provider } of ctx.llm.listProviders()) {
			// One unavailable adapter should not hide other configured providers.
			const entries = await ctx.llm.listModels(provider).catch(() => []);
			for (const entry of entries) {
				const model = await ctx.llm.resolveModelInfo(provider, entry.id).catch(() => undefined);
				if (!model) continue;
				models.push({
					provider, id: entry.id, name: entry.name,
					input: [...(model.inputModalities ?? entry.inputModalities ?? ["text"])],
					efforts: model.reasoning?.efforts.map(effort => effort.id) ?? [],
					contextWindow: model.context?.contextWindow ?? null,
				});
			}
		}
		send({ type, id, models });
		return;
	}
	if (type === "open" || type === "commit-legacy") {
		if (!answererReady && !privatePractice && !privateBeta && !product && process.env.LH_DSH_DESKTOP_PROVIDERS === "1") {
			// Claim only ordinary questions on an active LearnHarness lesson.
			// Workspace approvals use a separate scoped DSH answerer.
			ctx.on("user-questions/request", async (request, next) => {
				const sessionId = request.agent?.session.id;
				if (!sessionId || !lessons.has(sessionId) || request.questions.some(q => q.intent)) return next();
				request.signal?.throwIfAborted();
				const requestId = randomUUID();
				const call = ++nextCall;
				const { promise, resolve, reject } = Promise.withResolvers<AskUserQuestionAnswer>();
				const abort = () => reject(new Error("Clarification cancelled"));
				clarifications.set(requestId, { sessionId, resolve, abort });
				request.signal?.addEventListener("abort", abort, { once: true });
				try {
					send({ type: "clarification", id: call, sessionId, card: { requestId, questions: request.questions } });
					return await promise;
				} finally {
					request.signal?.removeEventListener("abort", abort);
					clarifications.delete(requestId);
					send({ type: "clarification-closed", id: call, sessionId, requestId });
				}
			}, { prepend: true });
			answererReady = true;
		}
		const { sessionId, instructions, model, practice } = message.lesson;
		if (!!practice !== privatePractice) throw new Error("Wrong DSH classroom profile");
		const spec = {
			sessionId, instructions, practice, workspace: message.lesson.workspace,
			studyPreferences: message.lesson.studyPreferences,
			model: modelSelection(model),
			tools: message.tools.map(tool => ({
				...tool,
				execute: (callId: string, input: unknown, signal: AbortSignal) => execute(sessionId, tool.name, callId, input, signal),
			})),
		};
		const lesson = type === "open" ? await openLesson(spec, message.mode) : await commitLegacy(message.reservation, spec);
		lessons.set(sessionId, lesson);
		send({ type: "result", id, result: lesson.result("", true) });
		return;
	}
	const lesson = lessons.get(message.sessionId);
	if (!lesson) throw new Error("Lesson is not active");
	const stream = (event: StreamUpdate) => send({ type: "stream", id, event });
	let text = "";
	switch (type) {
		case "prompt": text = await lesson.prompt(message.input, stream); break;
		case "interlude": text = await lesson.interlude(message.input, stream); break;
		case "answer": text = await lesson.answer(message.answers, stream, message.followup); break;
		case "cancel": workspaceBridge?.cancel(message.sessionId); lesson.cancel(); break;
		case "release":
			workspaceBridge?.cancel(message.sessionId);
			await lesson.close();
			lessons.delete(message.sessionId);
			break;
	}
	send({ type: "result", id, result: lesson.result(text) });
}

process.on("message", (message: FromApplication) => {
	void receive(message).catch(error => {
		if (process.env.LH_DSH_DEBUG === "1") {
			console.error("[lh-dsh-worker] request failed", message.type, message.id, error instanceof Error ? error.stack ?? error.message : error);
		}
		send({
			type: "error", id: message.id, error: error instanceof Error ? error.message : "Classroom request failed",
			...(error instanceof ClassroomModelError && { modelFailure: error.failure }),
		});
	});
});

process.once("disconnect", async () => {
	workspaceBridge?.cancel();
	for (const pending of clarifications.values()) pending.abort();
	editing?.controller.abort();
	for (const controller of generations.values()) controller.abort();
	for (const call of calls.values()) call.reject(new Error("Classroom disconnected"));
	try { await (await host).close(); }
	finally { if (product && !product.close()) process.exitCode = 1; }
});
