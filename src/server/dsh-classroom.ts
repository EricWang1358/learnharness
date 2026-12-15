import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { fork } from "node:child_process";
import { validateToolArguments, type AssistantMessageEvent, type JsonObject, type JsonValue, type Usage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { PluginManagedAgentRunner } from "../core/plugin-agents.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { dshAnswers, questionStep } from "./dsh-questions.ts";
import type {
	Command, DshModel, FromApplication, FromHost, LegacyControl, LegacyLessonReservation, LessonOpenMode, LessonPrompt, LessonResult, LessonSpec, ManagedAgentEvent, ManagedAgentRequest, ManagedAgentToolResult,
	PluginStreamRequest, QuestionBatch, StreamUpdate, TextRequest, TextResult,
} from "../core/contracts/dsh-classroom.ts";

type Stream = (event: StreamUpdate) => void;
type Tool = AgentTool<any>;
type ResponseValue = LessonResult | DshModel[] | TextResult | string | undefined;
type Operation = Command | { type: "catalog" | "desktop-entry" } | { type: "generate"; input: TextRequest };
interface Request {
	resolve: (value: ResponseValue) => void;
	reject: (error: Error) => void;
	stream?: Stream;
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

interface ManagedExecution {
	event(event: ManagedAgentEvent, checkpoint?: number): void;
	done(usage: Usage): void;
	fail(error: Error): void;
}

export function startClassroom(options: {
	node: string; entry: string; cwd: string; env: NodeJS.ProcessEnv;
	onNativeTurn?: (sessionId: string, busy: boolean, result?: LessonResult) => void;
}) {
	let child: ReturnType<typeof fork>;
	try {
		child = fork(options.entry, [], {
			execPath: options.node, execArgv: [], cwd: options.cwd, env: options.env,
			stdio: ["ignore", "ignore", options.env.LH_DSH_DEBUG === "1" ? "pipe" : "ignore", "ipc"],
		});
	} catch (error) {
		throw new Error("DSH classroom could not start", { cause: error });
	}
	const requests = new Map<number, Request>();
	const lessons = new Map<string, { tools: Map<string, Tool>; batch: QuestionBatch }>();
	const executions = new Map<number, AbortController>();
	let nextId = 0;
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
			if (lesson && message.result) lesson.batch = message.result.batch;
			return options.onNativeTurn?.(message.sessionId, message.busy, message.result);
		}
		if (message.type === "execute") return void execute(message);
		if (message.type === "abort") return executions.get(message.id)?.abort();
		const pending = requests.get(message.id);
		if (!pending && message.type === "error") {
			pluginStreams.get(message.id)?.error(new Error(message.error));
			pluginStreams.delete(message.id);
			managedExecutions.get(message.id)?.fail(new Error(message.error));
			return;
		}
		if (!pending) return;
		if (message.type === "stream") return pending.stream?.(message.event);
		requests.delete(message.id);
		if (message.type === "result" || message.type === "generated") pending.resolve(message.result);
		else if (message.type === "catalog") pending.resolve(message.models);
		else if (message.type === "desktop-entry") pending.resolve(message.url);
		else if (message.type === "legacy-ack") pending.resolve(undefined);
		else pending.reject(new Error(message.error));
	});

	function request(command: LegacyControl): Promise<undefined>;
	function request(command: Exclude<Command, LegacyControl>, stream?: Stream): Promise<LessonResult>;
	function request(command: { type: "catalog" }): Promise<DshModel[]>;
	function request(command: { type: "desktop-entry" }): Promise<string>;
	function request(command: { type: "generate"; input: TextRequest }, stream: Stream, signal: AbortSignal): Promise<TextResult>;
	function request(command: Operation, stream?: Stream, signal?: AbortSignal) {
		const id = ++nextId;
		const cancel = () => send({ id, type: "cancel-generation" });
		return new Promise<ResponseValue>((resolve, reject) => {
			signal?.throwIfAborted();
			if (!child.connected) return reject(new Error("DSH classroom disconnected"));
			signal?.addEventListener("abort", cancel, { once: true });
			requests.set(id, { resolve, reject, stream });
			send({ id, ...command });
		}).finally(() => signal?.removeEventListener("abort", cancel));
	}

	async function run(command: Extract<Command, { type: "open" | "commit-legacy" | "prompt" | "answer" }>, stream?: Stream) {
		const sessionId = "lesson" in command ? command.lesson.sessionId : command.sessionId;
		const lesson = lessons.get(sessionId);
		if (!lesson) throw new Error("Lesson is not active");
		const result = await request(command, stream);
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
		const entry = { tools: new Map(registry.map(tool => [tool.name, tool])), batch: { questions: [], companions: [] } };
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
		catalog: () => request({ type: "catalog" }),
		desktopEntry: () => request({ type: "desktop-entry" }),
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
		close() {
			if (child.connected) child.disconnect();
			return exited;
		},
	};
}
