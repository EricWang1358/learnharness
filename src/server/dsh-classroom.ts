import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { fork } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { emit } from "../core/events.ts";
import { validateToolArguments, type AssistantMessageEvent, type JsonObject, type JsonValue, type Usage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { QuizReview } from "../agent/tools/quiz-review.ts";
import type { PluginManagedAgentRunner } from "../core/plugin-agents.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { dshAnswers, questionStep } from "./dsh-questions.ts";
import type { DshNoteReceipt, DshPanel, DshPermissionCatalog, DshProviderEdit, DshWorkspaceEvent } from "../core/contracts/dsh-classroom.ts";
import type {
	Command, DshMarkdownLookup, DshMarkdownOutput, DshModel, FromApplication, FromHost, LegacyControl, LegacyLessonReservation, LessonOpenMode, LessonPrompt, LessonResult, LessonSpec, ManagedAgentEvent, ManagedAgentRequest, ManagedAgentToolResult,
	InterludePrompt, PluginStreamRequest, PrivateBetaDshDefault, PrivateBetaDshDesktopEntry, QuestionBatch, StreamUpdate, TextRequest, TextResult,
} from "../core/contracts/dsh-classroom.ts";

type Stream = (event: StreamUpdate) => void;
type Tool = AgentTool<any>;
type ResponseValue = LessonResult | DshNoteReceipt | DshMarkdownOutput | DshModel[] | DshPanel | DshPermissionCatalog | boolean | TextResult | PrivateBetaDshDefault | PrivateBetaDshDefault[] | string | undefined | null;
type PermissionEdit = Extract<FromApplication, { type: "default-permission" | "approval-answer" }>;
type PermissionCommand = Omit<Extract<PermissionEdit, { type: "default-permission" }>, "id">
	| Omit<Extract<PermissionEdit, { type: "approval-answer" }>, "id">;
type Operation = Command | { type: "catalog" | "private-beta-default" } | { type: "desktop-entry"; workspaceRoot?: string; uiLanguage?: "zh" | "en" } | { type: "generate"; input: TextRequest }
	| { type: "product-choices" } | { type: "product-select"; choice: PrivateBetaDshDefault }
	| { type: "providers"; edit: DshProviderEdit }
	| { type: "permissions" } | PermissionCommand
	| { type: "note-receipt"; taskId: string }
	| { type: "markdown-output"; lookup: DshMarkdownLookup };
interface Request {
	resolve: (value: ResponseValue) => void;
	reject: (error: Error) => void;
	stream?: Stream;
	privateBetaDefault?: true;
	productModel?: "product-choices" | "product-select";
}

function privateBetaSelection(value: unknown): PrivateBetaDshDefault | null | undefined {
	if (value === null) return null;
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		Object.keys(value).some(key => key !== "provider" && key !== "model" && key !== "effort")) return;
	const { provider, model, effort } = value as Record<string, unknown>;
	if (typeof provider !== "string" || !provider || provider.length > 96 ||
		typeof model !== "string" || !model || model.length > 256 ||
		(effort !== undefined && (typeof effort !== "string" || !effort || effort.length > 96))) return;
	return { provider, model, ...(effort === undefined ? {} : { effort }) };
}

function privateBetaDesktopEntryValue(value: unknown): PrivateBetaDshDesktopEntry | undefined {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		Object.keys(value).length !== 2 || !Object.hasOwn(value, "origin") || !Object.hasOwn(value, "entryUrl")) return;
	const { origin, entryUrl } = value as Record<string, unknown>;
	if (typeof origin !== "string" || typeof entryUrl !== "string") return;
	const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})$/u.exec(origin)?.[1];
	if (!port || Number(port) < 1024 || Number(port) > 65_535) return;
	const root = origin + "/?token=";
	const token = entryUrl.startsWith(root) ? entryUrl.slice(root.length) : "";
	if (!/^[A-Za-z0-9_-]{43}$/u.test(token) || Buffer.from(token, "base64url").toString("base64url") !== token) return;
	return { origin, entryUrl };
}

function abortError(): Error {
	return Object.assign(new Error("Plugin inference cancelled or disabled"), { name: "AbortError" });
}

/** Keep closures and LearnHarness data in the application. DSH owns the loop. */
async function executeTeachingTool(tool: Tool, call: Extract<FromHost, { type: "execute" }>, signal: AbortSignal) {
	const input = tool.prepareArguments ? tool.prepareArguments(call.input) : call.input;
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected question arguments");
	const args = validateToolArguments(tool, {
		type: "toolCall", name: tool.name, id: call.callId, arguments: input as JsonObject,
	});
	const result = await tool.execute(call.callId, args, signal);
	const text = result.content.map(block => block.type === "text" ? block.text : "").join("\n");
	if (result.isError) throw new Error(text);
	const cleanPracticePose = tool.name === "problem" && result.terminate === true;
	return {
		text, waitForAnswer: result.terminate === true && !cleanPracticePose,
		conclude: cleanPracticePose || (tool.name === "probe_done" && result.details?.ok === true),
		detailsJson: JSON.stringify(result.details ?? null),
	};
}

// DSH grants workspace-write tools access to the platform temp root too.
// Give each desktop host a private temp area before any DSH module loads.
function classroomEnvironment(env: NodeJS.ProcessEnv) {
	const native = env.LH_DSH_NATIVE_WORKSPACE === "1";
	if ((!native && env.LH_DSH_DESKTOP_PROVIDERS !== "1") || env.LH_DSH_PRIVATE_BETA_DEFAULT === "1" ||
		env.LH_DSH_PRIVATE_PRACTICE === "1" || env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1") return env;
	// The ordinary desktop normally forwards only the resolved DSH_HOME,
	// which already lives inside LH_DATA_DIR. Never fall back to process.cwd().
	const data = env.LH_DATA_DIR || env.DSH_HOME;
	if (!data || !isAbsolute(data)) throw new Error("DSH classroom storage is unavailable");
	const root = realpathSync.native(data);
	const temp = join(root, native ? "native-worker-temp" : "worker-temp");
	mkdirSync(temp, { mode: 0o700, recursive: true });
	if (!lstatSync(temp).isDirectory() || realpathSync.native(temp) !== temp) throw new Error("DSH classroom temp unavailable");
	return { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
}

interface ManagedExecution {
	event(event: ManagedAgentEvent, checkpoint?: number): void;
	done(usage: Usage): void;
	fail(error: Error): void;
}

export function startClassroom(options: {
	node: string; entry: string; cwd: string; env: NodeJS.ProcessEnv;
	onNativeTurn?: (sessionId: string, busy: boolean, result?: LessonResult) => void;
	onWorkspaceEvent?: (event: DshWorkspaceEvent) => void;
	onCatalogChanged?: () => void;
}) {
	let child: ReturnType<typeof fork>;
	try {
		child = fork(options.entry, [], {
			execPath: options.node, execArgv: [], cwd: options.cwd, env: classroomEnvironment(options.env),
			stdio: ["ignore", "ignore", options.env.LH_DSH_DEBUG === "1" ? "pipe" : "ignore", "ipc"],
		});
	} catch (error) {
		throw new Error("DSH classroom could not start", { cause: error });
	}
	const peerLost = new AbortController();
	let native: { desktopEntry(workspaceRoot?: string, uiLanguage?: "zh" | "en"): Promise<string>; close(): Promise<void>; peerLost: AbortSignal } | undefined;
	const requests = new Map<number, Request>();
	const lessons = new Map<string, { tools: Map<string, Tool>; batch: QuestionBatch; review: QuizReview }>();
	const cards = new Map<string, Extract<FromHost, { type: "clarification" }>>();
	const approvals = new Map<string, string>();
	const executions = new Map<number, AbortController>();
	let nextId = 0;
	let privateBetaEntry: { id: number; settle: (entry?: PrivateBetaDshDesktopEntry) => void } | undefined;
	const pluginStreams = new Map<number, ReadableStreamDefaultController<AssistantMessageEvent>>();
	const managedExecutions = new Map<number, ManagedExecution>();
	// On Windows disconnect can be followed by exit without a close event.
	const exited = new Promise<void>(resolve => {
		child.once("exit", () => resolve());
		child.once("close", () => resolve());
	});
	if (child.stderr) child.stderr.on("data", chunk => {
		for (const line of String(chunk).trimEnd().split("\n")) console.error(`[lh-dsh-worker] ${line}`);
	});

	function disconnect() {
		void native?.close();
		for (const [requestId, sessionId] of approvals) {
			options.onWorkspaceEvent?.({ type: "approval-closed", requestId, sessionId, outcome: "cancelled" });
		}
		approvals.clear();
		if (cards.size) {
			cards.clear();
			emit("chats-changed", {});
		}
		peerLost.abort();
		privateBetaEntry?.settle();
		for (const controller of executions.values()) controller.abort();
		for (const execution of managedExecutions.values()) execution.fail(new Error("DSH classroom disconnected"));
		for (const pending of requests.values()) pending.reject(new Error("DSH classroom disconnected"));
		for (const stream of pluginStreams.values()) stream.error(new Error("DSH classroom disconnected"));
		pluginStreams.clear();
		requests.clear();
		lessons.clear();
		managedExecutions.clear();
	}
	child.once("disconnect", disconnect);
	child.once("error", disconnect);
	child.once("exit", disconnect);
	child.once("close", () => peerLost.abort());

	function send(message: FromApplication) {
		if (child.connected) child.send(message, error => {
			if (error) disconnect();
		});
	}

	async function execute(call: Extract<FromHost, { type: "execute" }>) {
		const controller = new AbortController();
		executions.set(call.id, controller);
		try {
			const tool = lessons.get(call.sessionId)?.tools.get(call.name);
			if (!tool) throw new Error("Unknown teaching tool");
			const result = await executeTeachingTool(tool, call, controller.signal);
			send({ type: "tool-result", id: call.id, result });
		} catch (error) {
			send({ type: "tool-error", id: call.id, error: error instanceof Error ? error.message : "Tool failed" });
		} finally {
			executions.delete(call.id);
		}
	}

	child.on("message", (message: FromHost) => {
		if (message.type === "catalog-changed") return options.onCatalogChanged?.();
		if (message.type === "workspace-event") {
			const { event } = message;
			if (event.type === "approval-closed") approvals.delete(event.requestId);
			else if (!lessons.has(event.sessionId) || !options.onWorkspaceEvent) {
				// A missing UI cannot grant an operation or leave the turn blocked.
				if (event.type === "approval") send({ type: "approval-answer", id: ++nextId,
					sessionId: event.sessionId, requestId: event.requestId, allow: false });
				return;
			} else if (event.type === "approval") approvals.set(event.requestId, event.sessionId);
			options.onWorkspaceEvent?.(event);
			return;
		}
		if (message.type === "clarification") {
			if (lessons.has(message.sessionId)) {
				cards.set(message.card.requestId, message);
				emit("chats-changed", {});
			}
			return;
		}
		if (message.type === "clarification-closed") {
			if (cards.delete(message.requestId)) emit("chats-changed", {});
			return;
		}
		if (message.type === "private-beta-desktop-entry") {
			if (privateBetaEntry?.id === message.id) privateBetaEntry.settle(privateBetaDesktopEntryValue(message.entry));
			return;
		}
		if (message.type === "plugin-stream") {
			const stream = pluginStreams.get(message.id);
			stream?.enqueue(message.event);
			if (message.event.type === "done" || message.event.type === "error") {
				pluginStreams.delete(message.id);
				stream?.close();
			}
			return;
		}
		if (message.type === "managed-event") {
			managedExecutions.get(message.id)?.event(message.event, message.checkpoint);
			return;
		}
		if (message.type === "managed-done") {
			managedExecutions.get(message.id)?.done(message.usage);
			return;
		}
		if (message.type === "native-turn") {
			const lesson = lessons.get(message.sessionId);
			if (message.busy && !message.result) lesson?.review.reset();
			if (lesson && message.result) lesson.batch = message.result.batch;
			return options.onNativeTurn?.(message.sessionId, message.busy, message.result);
		}
		if (message.type === "execute") return void execute(message);
		if (message.type === "abort") return executions.get(message.id)?.abort();
		// Never accept a stable/untyped reply or an SDK error for the
		// matching private call. Unrelated numeric requests keep their ABI.
		if (privateBetaEntry && "id" in message && privateBetaEntry.id === message.id) {
			privateBetaEntry.settle();
			return;
		}
		const pending = requests.get(message.id);
		if (!pending && message.type === "error") {
			pluginStreams.get(message.id)?.error(new Error(message.error));
			pluginStreams.delete(message.id);
			managedExecutions.get(message.id)?.fail(new Error(message.error));
			return;
		}
		if (!pending) return;
		if (pending.productModel || message.type === "product-select" || message.type === "product-choices") {
			requests.delete(message.id);
			if (pending.productModel === "product-choices" && message.type === pending.productModel &&
				Array.isArray(message.choices) && message.choices.length <= 256) {
				const choices = message.choices.map(privateBetaSelection);
				if (choices.every((item): item is PrivateBetaDshDefault => !!item)) return pending.resolve(choices);
			}
			if (pending.productModel === "product-select" && message.type === pending.productModel) {
				const selection = privateBetaSelection(message.selection);
				if (selection) return pending.resolve(selection);
			}
			pending.reject(new Error("DSH profile selection unavailable"));
			return;
		}
		if (pending.privateBetaDefault || message.type === "private-beta-default") {
			requests.delete(message.id);
			const selection = pending.privateBetaDefault && message.type === "private-beta-default"
				? privateBetaSelection(message.selection) : undefined;
			if (selection === undefined) pending.reject(new Error("DSH profile selection unavailable"));
			else pending.resolve(selection);
			return;
		}
		if (message.type === "stream") return pending.stream?.(message.event);
		requests.delete(message.id);
		if (message.type === "result" || message.type === "generated") pending.resolve(message.result);
		else if (message.type === "catalog") pending.resolve(message.models);
		else if (message.type === "providers") pending.resolve(message.panel);
		else if (message.type === "permissions") pending.resolve(message.catalog);
		else if (message.type === "approval-answer" || message.type === "default-permission") pending.resolve(message.ok);
		else if (message.type === "markdown-output") pending.resolve(message.output);
		else if (message.type === "note-receipt") pending.resolve(message.receipt);
		else if (message.type === "desktop-entry") pending.resolve(message.url);
		else if (message.type === "legacy-ack") pending.resolve(undefined);
		else pending.reject(new Error(message.error, { cause: message.modelFailure }));
	});

	function request(command: LegacyControl): Promise<undefined>;
	function request(command: Exclude<Command, LegacyControl>, stream?: Stream): Promise<LessonResult>;
	function request(command: { type: "catalog" }): Promise<DshModel[]>;
	function request(command: { type: "providers"; edit: DshProviderEdit }): Promise<DshPanel>;
	function request(command: { type: "permissions" }): Promise<DshPermissionCatalog>;
	function request(command: { type: "note-receipt"; taskId: string }): Promise<DshNoteReceipt | undefined>;
	function request(command: PermissionCommand): Promise<boolean>;
	function request(command: { type: "markdown-output"; lookup: DshMarkdownLookup }, stream: undefined, signal: AbortSignal): Promise<DshMarkdownOutput | undefined>;
	function request(command: { type: "desktop-entry"; workspaceRoot?: string; uiLanguage?: "zh" | "en" }): Promise<string>;
	function request(command: { type: "private-beta-default" }): Promise<PrivateBetaDshDefault | null>;
	function request(command: { type: "product-choices" }, stream: undefined, signal: AbortSignal): Promise<PrivateBetaDshDefault[]>;
	function request(command: { type: "product-select"; choice: PrivateBetaDshDefault }, stream: undefined, signal: AbortSignal): Promise<PrivateBetaDshDefault>;
	function request(command: { type: "generate"; input: TextRequest }, stream: Stream, signal: AbortSignal): Promise<TextResult>;
	function request(command: Operation, stream?: Stream, signal?: AbortSignal) {
		const id = ++nextId;
		const cancel = () => {
			if (command.type === "product-choices" || command.type === "product-select") {
				const pending = requests.get(id);
				if (requests.delete(id)) {
					send({ id, type: "cancel-product-select" });
					pending?.reject(new Error("DSH profile selection unavailable"));
				}
				return;
			}
			if (command.type === "markdown-output") {
				const pending = requests.get(id);
				requests.delete(id);
				pending?.reject(new Error("Markdown output unavailable"));
				return;
			}
			send({ id, type: "cancel-generation" });
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		return new Promise<ResponseValue>((resolve, reject) => {
			signal?.throwIfAborted();
			if (!child.connected) return reject(new Error("DSH classroom disconnected"));
			signal?.addEventListener("abort", cancel, { once: true });
			if (command.type === "private-beta-default") {
				requests.set(id, { resolve, reject, privateBetaDefault: true });
				timer = setTimeout(() => {
					if (requests.delete(id)) reject(new Error("DSH profile selection unavailable"));
				}, 15_000);
				timer.unref();
			} else if (command.type === "product-choices" || command.type === "product-select") {
				requests.set(id, { resolve, reject, productModel: command.type });
				// The first list also boots the Windows worker. Its caller already
				// owns the bounded startup signal, including peer loss and cancel.
				// The separate edit deadline only applies to a live editor.
				if (command.type === "product-select") {
					timer = setTimeout(cancel, 15_000);
					timer.unref();
				}
			} else requests.set(id, { resolve, reject, stream });
			send({ id, ...command });
		}).finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
		});
	}

	/** One pending read on this exact child, separately typed and bounded. */
	async function privateBetaDesktopEntry(signal: AbortSignal) {
		const unavailable = () => new Error("Native DSH entry unavailable");
		if (privateBetaEntry || signal.aborted || !child.connected) throw unavailable();
		const id = ++nextId;
		const bounded = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
		let cancel = () => {};
		try {
			const entry = await new Promise<PrivateBetaDshDesktopEntry>((resolve, reject) => {
				const settle = (entry?: PrivateBetaDshDesktopEntry) => {
					if (privateBetaEntry?.id !== id) return;
					privateBetaEntry = undefined;
					if (entry) resolve(entry);
					else reject(unavailable());
				};
				cancel = () => {
					if (privateBetaEntry?.id !== id) return;
					settle();
					try { send({ type: "cancel-private-beta-desktop-entry", id }); }
					catch { /* Nothing may restore a withdrawn reply. */ }
				};
				privateBetaEntry = { id, settle };
				bounded.addEventListener("abort", cancel, { once: true });
				try { send({ type: "private-beta-desktop-entry", id }); }
				catch { settle(); }
			});
			if (bounded.aborted || !child.connected) throw unavailable();
			return entry;
		} finally {
			bounded.removeEventListener("abort", cancel);
		}
	}

	async function run(command: Extract<Command, { type: "open" | "commit-legacy" | "prompt" | "interlude" | "answer" }>, stream?: Stream) {
		const sessionId = "lesson" in command ? command.lesson.sessionId : command.sessionId;
		const lesson = lessons.get(sessionId);
		if (!lesson) throw new Error("Lesson is not active");
		lesson.review.reset();
		const result = await request(command, stream).catch(error => {
			// The worker reports this receipt only after consuming the batch.
			// A later ordinary message must not silently submit the same answers.
			if (command.type === "answer" && error instanceof Error && error.cause && typeof error.cause === "object" &&
				"retryAnswerId" in error.cause && error.cause.retryAnswerId === command.answers.at(-1)?.id) {
				lesson.batch = { questions: [], companions: [] };
			}
			throw error;
		});
		const { batch } = result;
		lesson.batch = batch;
		return { ...result, question: batch.questions.length ? questionStep(batch).message : undefined };
	}

	// IPC can deliver an entire model response before the caller reads the next block.
	async function* pluginStream(input: PluginStreamRequest, signal: AbortSignal) {
		signal.throwIfAborted();
		if (!child.connected) throw new Error("DSH classroom disconnected");
		const id = ++nextId;
		const events = new ReadableStream<AssistantMessageEvent>({
			start(controller) { pluginStreams.set(id, controller); },
		});
		const cancel = () => {
			if (!pluginStreams.delete(id)) return;
			send({ id, type: "cancel-generation" });
		};
		const abort = () => {
			pluginStreams.get(id)?.error(abortError());
			cancel();
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			send({ id, type: "plugin-stream", input });
			yield* events;
		} finally {
			signal.removeEventListener("abort", abort);
			cancel();
		}
	}

	const managedAgent: PluginManagedAgentRunner["start"] = (request, tools, observer) => {
		if (!child.connected) throw new Error("DSH classroom disconnected");
		const id = ++nextId;
		const controller = new AbortController();
		const completion = Promise.withResolvers<Usage>();
		const registry = new Map(tools.map(tool => [tool.name, tool]));
		// Plugin-specific details belong to the record only. The host needs model content.
		const details = new Map<string, JsonValue>();
		function answer(callId: string, result: Awaited<ReturnType<Tool["execute"]>>) {
			if (controller.signal.aborted) return;
			if (result.details !== undefined) details.set(callId, JSON.parse(JSON.stringify(result.details)));
			const output: ManagedAgentToolResult = {
				content: result.content, isError: result.isError, terminate: result.terminate,
			};
			send({ type: "managed-tool-result", id, callId, result: output });
		}
		async function execute(call: Extract<ManagedAgentEvent, { kind: "tool-start" }>) {
			const tool = registry.get(call.name);
			if (!tool) throw new Error("Undeclared plugin tool");
			let args;
			try {
				const input = tool.prepareArguments ? tool.prepareArguments(call.input) : call.input;
				if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected tool arguments");
				args = validateToolArguments(tool, {
					type: "toolCall", name: tool.name, id: call.callId, arguments: input as JsonObject,
				});
			} catch (error) {
				return rejectTool(call.callId, error);
			}
			observer.onToolStart({ toolCallId: call.callId, toolName: call.name, input: args });
			if (tool.kind === "input") return;
			if (controller.signal.aborted) return;
			try {
				answer(call.callId, await tool.execute(call.callId, args, controller.signal));
			} catch (error) {
				rejectTool(call.callId, error);
			}
		}
		function rejectTool(callId: string, error: unknown) {
			const text = error instanceof Error ? error.message : "Plugin tool failed";
			answer(callId, { content: [{ type: "text", text }], details: null, isError: true });
		}
		function fail(error: unknown) {
			if (!managedExecutions.delete(id)) return;
			controller.abort();
			completion.reject(error);
			send({ id, type: "cancel-generation" });
		}
		managedExecutions.set(id, {
			fail,
			done(usage) {
				managedExecutions.delete(id);
				completion.resolve(usage);
			},
			event(event, checkpoint) {
				try {
					if (event.kind === "tool-start") return void execute(event).catch(fail);
					if (typeof checkpoint !== "number" || !Number.isSafeInteger(checkpoint) || checkpoint < 1) {
						throw new Error("Managed event checkpoint missing");
					}
					if (event.kind === "assistant") observer.onAssistant(event.message);
					else {
						const { toolCallId } = event.message;
						observer.onToolResult({ ...event.message, details: details.get(toolCallId) });
						details.delete(toolCallId);
					}
					if (!controller.signal.aborted) send({ type: "managed-committed", id, checkpoint });
				} catch (error) {
					fail(error);
				}
			},
		});
		const input: ManagedAgentRequest = {
			provider: request.model.provider, model: request.model.id, reasoningEffort: request.model.thinkingLevel,
			instructions: request.instructions, maxTurns: request.maxTurns, maxTokens: request.options?.maxTokens,
			...(request.isolated ? { isolated: true } : {}),
			messages: request.messages
				.filter(message => message.role === "user" || message.role === "toolResult" || message.role === "assistant")
				.map(message => {
					if (message.role !== "toolResult") return message;
					const { role, toolName, toolCallId, content, isError, timestamp } = message;
					return { role, toolName, toolCallId, content, isError, timestamp };
				}),
			tools: tools.map(({ name, description, parameters, endRun }) => ({
				name, description, parameters: parameters as Record<string, unknown>, endRun,
			})),
		};
		try {
			send({ type: "managed-agent", id, input });
		} catch (error) {
			fail(error);
		}
		return { completion: completion.promise, answer, abort: () => fail(abortError()) };
	};

	async function registerLesson(
		{ tools: registry, ...lesson }: LessonSpec & { tools: Tool[] },
		command: (spec: LessonSpec, tools: Extract<Command, { type: "open" }>["tools"]) => Extract<Command, { type: "open" | "commit-legacy" }>,
	) {
		if (lessons.has(lesson.sessionId)) throw new Error("Lesson is already active");
		const review = new QuizReview();
		const entry = { review, tools: new Map(registry.map(tool => [tool.name, review.wrap(tool)])), batch: { questions: [], companions: [] } };
		lessons.set(lesson.sessionId, entry);
		try {
			return await run(command(lesson, registry.map(({ name, description, parameters }) => ({ name, description, parameters }))));
		} catch (error) {
			if (lessons.get(lesson.sessionId) === entry) lessons.delete(lesson.sessionId);
			throw error;
		}
	}

	return {
		exited,
		peerLost: peerLost.signal,
		catalog: () => request({ type: "catalog" }),
		providers: (edit: DshProviderEdit) => request({ type: "providers", edit }),
		permissions: () => request({ type: "permissions" }),
		noteReceipt: (taskId: string) => request({ type: "note-receipt", taskId }),
		updateDefaultPermission: (value: string) => request({ type: "default-permission", value }),
		async answerApproval(sessionId: string, requestId: string, allow: boolean) {
			if (approvals.get(requestId) !== sessionId || !child.connected || typeof allow !== "boolean") return false;
			return request({ type: "approval-answer", sessionId, requestId, allow });
		},
		clarification(sessionId: string) {
			return [...cards.values()].find(c => c.sessionId === sessionId)?.card ?? null;
		},
		reply(sessionId: string, requestId: string, answers: unknown) {
			const pending = cards.get(requestId);
			if (!pending || pending.sessionId !== sessionId || !child.connected ||
				!Array.isArray(answers) || answers.length !== pending.card.questions.length) return false;
			for (const [i, q] of pending.card.questions.entries()) {
				const a = answers[i];
				if (!a || a.id !== q.id || !Array.isArray(a.selected) ||
					new Set(a.selected).size !== a.selected.length ||
					a.selected.some((label: unknown) => !q.options?.some(o => o.label === label)) ||
					(a.custom !== undefined && (typeof a.custom !== "string" || !a.custom.trim() || a.custom.length > 4096)) ||
					(!q.multiSelect && a.selected.length + Number(!!a.custom) > 1)) return false;
			}
			cards.delete(requestId);
			emit("chats-changed", {});
			send({ type: "clarification-answer", id: pending.id, requestId, sessionId,
				answers: answers.map(({ id, selected, custom }) => ({ id, selected, custom })) });
			return true;
		},
		markdownOutput: (lookup: DshMarkdownLookup) => request({ type: "markdown-output", lookup }, undefined, AbortSignal.timeout(1200)),
		async desktopEntry(workspaceRoot?: string, uiLanguage?: "zh" | "en"): Promise<string> {
			if (options.env.LH_DSH_DESKTOP_PROVIDERS !== "1" || options.env.LH_DSH_PRIVATE_BETA_DEFAULT === "1" ||
				options.env.LH_DSH_PRIVATE_PRACTICE === "1") return request({ type: "desktop-entry",
					...(uiLanguage && options.env.LH_DSH_NATIVE_WORKSPACE === "1" && { uiLanguage }),
					...(options.env.LH_DSH_NATIVE_WORKSPACE === "1" && workspaceRoot && { workspaceRoot }) });
			if (!child.connected || peerLost.signal.aborted) throw new Error("Native DSH entry unavailable");
			if (!native || native.peerLost.aborted) {
				const cwd = join(options.cwd, "native-workspace");
				mkdirSync(cwd, { recursive: true });
				const env: NodeJS.ProcessEnv = { ...options.env, LH_DSH_NATIVE_WORKSPACE: "1" };
				delete env.LH_DSH_DESKTOP_PROVIDERS;
				native = startClassroom({ node: options.node, entry: options.entry, cwd, env });
			}
			// Only the Electron main process receives this ephemeral login URL.
			return native.desktopEntry(workspaceRoot, uiLanguage);
		},
		privateBetaDesktopEntry,
		privateBetaDefault: () => request({ type: "private-beta-default" }),
		productChoices: (signal: AbortSignal) => request({ type: "product-choices" }, undefined, signal),
		productSelect: (choice: PrivateBetaDshDefault, signal: AbortSignal) =>
			request({ type: "product-select", choice }, undefined, signal),
		generate(input: TextRequest, signal: AbortSignal, delta: (text: string) => void) {
			return request({ type: "generate", input }, event => {
				if (event.type === "text") delta(event.text);
			}, signal);
		},
		pluginStream,
		managedAgent,
		open(lesson: LessonSpec & { tools: Tool[] }, mode: LessonOpenMode = false) {
			return registerLesson(lesson, (spec, tools) => ({ type: "open", lesson: spec, mode, tools }));
		},
		reserveLegacy: (reservation: LegacyLessonReservation, model: LessonSpec["model"]) =>
			request({ type: "reserve-legacy", reservation, model }),
		discardLegacy: (reservation: LegacyLessonReservation) => request({ type: "discard-legacy", reservation }),
		commitLegacy(reservation: LegacyLessonReservation, lesson: LessonSpec & { tools: Tool[] }) {
			return registerLesson(lesson, (spec, tools) => ({ type: "commit-legacy", reservation, lesson: spec, tools }));
		},
		finishLegacy: (reservation: LegacyLessonReservation) => request({ type: "finish-legacy", reservation }),
		recoverLegacy: (sessionId: string, inputId: string, sourceHash: string) => request({ type: "recover-legacy", sessionId, inputId, sourceHash }),
		async prompt(sessionId: string, input: string | LessonPrompt, stream?: Stream, history?: readonly LhMessage[]) {
			const prompt = typeof input === "string" ? { text: input } : input;
			const batch = lessons.get(sessionId)?.batch;
			if (history && batch?.questions.length) {
				// Silent dismissals stay local until the next learner message.
				const answers = dshAnswers(batch, history);
				return run({ type: "answer", sessionId, answers, followup: prompt }, stream);
			}
			return run({ type: "prompt", sessionId, input: prompt }, stream);
		},
		async interlude(sessionId: string, input: InterludePrompt, stream?: Stream) {
			const batch = lessons.get(sessionId)?.batch;
			const owner = batch?.questions[0]?.owner.id ?? batch?.practiceOwnerId;
			if (!input.suspendedOwnerId || owner !== input.suspendedOwnerId) {
				throw new Error("Classroom question changed");
			}
			return run({ type: "interlude", sessionId, input }, stream);
		},
		async answer(sessionId: string, messages: readonly LhMessage[], stream?: Stream, followup?: LessonPrompt) {
			const lesson = lessons.get(sessionId);
			if (!lesson) throw new Error("Lesson is not active");
			const answers = dshAnswers(lesson.batch, messages);
			return run({ type: "answer", sessionId, answers, followup }, stream);
		},
		cancel: (sessionId: string) => request({ type: "cancel", sessionId }),
		async release(sessionId: string) {
			await request({ type: "release", sessionId });
			lessons.delete(sessionId);
		},
		async close(): Promise<void> {
			peerLost.abort();
			if (child.connected) child.disconnect();
			await Promise.all([exited, native?.close()]);
		},
	};
}
