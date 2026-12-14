import { fork } from "node:child_process";
import { validateToolArguments, type JsonObject } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { LhMessage } from "../core/native-messages.ts";
import { dshAnswers, questionStep } from "./dsh-questions.ts";
import type {
	Command, DshModel, FromApplication, FromHost, LessonOpenMode, LessonPrompt, LessonResult, LessonSpec, PluginStreamRequest, QuestionBatch, StreamUpdate, TextRequest, TextResult,
} from "../core/contracts/dsh-classroom.ts";

type Stream = (event: StreamUpdate) => void;
type Tool = AgentTool<any>;
type ResponseValue = LessonResult | DshModel[] | TextResult | string;
type Operation = Command | { type: "catalog" | "desktop-entry" } | { type: "generate"; input: TextRequest };
interface Request {
	resolve: (value: ResponseValue) => void;
	reject: (error: Error) => void;
	stream?: Stream;
}

function abortError(): Error {
	return Object.assign(new Error("Plugin inference cancelled or disabled"), { name: "AbortError" });
}

function bounded<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(abortError());
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(abortError());
		signal.addEventListener("abort", abort, { once: true });
		void value.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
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
	return {
		text, waitForAnswer: result.terminate === true,
		conclude: tool.name === "probe_done" && result.details?.ok === true,
		detailsJson: JSON.stringify(result.details ?? null),
	};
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
	const pluginStreams = new Map<number, (message: Extract<FromHost, { type: "plugin-stream" }>) => void>();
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
		for (const pending of requests.values()) pending.reject(new Error("DSH classroom disconnected"));
		requests.clear();
		lessons.clear();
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
			pluginStreams.get(message.id)?.(message);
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
		if (!pending) return;
		if (message.type === "stream") return pending.stream?.(message.event);
		requests.delete(message.id);
		if (message.type === "result" || message.type === "generated") pending.resolve(message.result);
		else if (message.type === "catalog") pending.resolve(message.models);
		else if (message.type === "desktop-entry") pending.resolve(message.url);
		else pending.reject(new Error(message.error));
	});

	function request(command: Command, stream?: Stream): Promise<LessonResult>;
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

	async function run(command: Extract<Command, { type: "open" | "prompt" | "answer" }>, stream?: Stream) {
		const sessionId = command.type === "open" ? command.lesson.sessionId : command.sessionId;
		const lesson = lessons.get(sessionId);
		if (!lesson) throw new Error("Lesson is not active");
		const result = await request(command, stream);
		const { batch } = result;
		lesson.batch = batch;
		return { ...result, question: batch.questions.length ? questionStep(batch).message : undefined };
	}

	function pluginStream(input: Extract<FromApplication, { type: "plugin-stream" }>["input"], signal: AbortSignal) {
		const id = ++nextId;
		let pending = Promise.withResolvers<Extract<FromHost, { type: "plugin-stream" }>>();
		const cancel = () => send({ id, type: "cancel-generation" });
		const next = () => bounded(pending.promise, signal);
		pluginStreams.set(id, message => {
			const current = pending;
			pending = Promise.withResolvers();
			current.resolve(message);
		});
		signal.addEventListener("abort", cancel, { once: true });
		send({ id, type: "plugin-stream", input });
		return {
			async *[Symbol.asyncIterator]() {
				try {
					for (;;) {
						const { event } = await next();
						yield event;
						if (event.type === "done" || event.type === "error") return;
					}
				} finally {
					signal.removeEventListener("abort", cancel);
					pluginStreams.delete(id);
				}
			},
		};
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
		async open({ tools: registry, ...lesson }: LessonSpec & { tools: Tool[] }, mode: LessonOpenMode = false) {
			if (lessons.has(lesson.sessionId)) throw new Error("Lesson is already active");
			lessons.set(lesson.sessionId, { tools: new Map(registry.map(tool => [tool.name, tool])), batch: { questions: [], companions: [] } });
			try {
				return await run({
					type: "open", lesson, mode,
					tools: registry.map(({ name, description, parameters }) => ({ name, description, parameters })),
				});
			} catch (error) {
				lessons.delete(lesson.sessionId);
				throw error;
			}
		},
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
