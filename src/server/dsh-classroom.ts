import { fork } from "node:child_process";
import { validateToolArguments, type JsonObject } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
	Answer, Command, FromApplication, FromHost, LessonResult, LessonSpec, StreamUpdate,
} from "../core/contracts/dsh-classroom.ts";

type Stream = (event: StreamUpdate) => void;
type Tool = AgentTool<any>;
interface Request {
	resolve: (value: LessonResult) => void;
	reject: (error: Error) => void;
	stream?: Stream;
}

/** Keep closures and LearnHarness data in the application. DSH owns the loop. */
async function executeQuestion(tool: Tool, call: Extract<FromHost, { type: "execute" }>, signal: AbortSignal) {
	const input = tool.prepareArguments ? tool.prepareArguments(call.input) : call.input;
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected question arguments");
	const args = validateToolArguments(tool, {
		type: "toolCall", name: tool.name, id: call.callId, arguments: input as JsonObject,
	});
	const result = await tool.execute(call.callId, args, signal);
	const text = result.content.map(block => block.type === "text" ? block.text : "").join("\n");
	if (result.isError) throw new Error(text);
	return { text, waitForAnswer: result.terminate === true };
}

export function startClassroom(options: { node: string; entry: string; cwd: string; env: NodeJS.ProcessEnv }) {
	const child = fork(options.entry, [], {
		execPath: options.node, execArgv: [], cwd: options.cwd, env: options.env,
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const requests = new Map<number, Request>();
	const tools = new Map<string, Map<string, Tool>>();
	const executions = new Map<number, AbortController>();
	let nextId = 0;
	// On Windows disconnect can be followed by exit without a close event.
	const exited = new Promise<void>(resolve => {
		child.once("exit", () => resolve());
		child.once("close", () => resolve());
	});




	function disconnect() {
		for (const controller of executions.values()) controller.abort();
		for (const pending of requests.values()) pending.reject(new Error("DSH classroom disconnected"));
		requests.clear();
		tools.clear();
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
			const tool = tools.get(call.sessionId)?.get(call.name);
			if (!tool) throw new Error("Unknown teaching tool");
			const result = await executeQuestion(tool, call, controller.signal);
			send({ type: "tool-result", id: call.id, ...result });
		} catch (error) {
			send({ type: "tool-error", id: call.id, error: error instanceof Error ? error.message : "Tool failed" });
		} finally {
			executions.delete(call.id);
		}
	}

	child.on("message", (message: FromHost) => {
		if (message.type === "execute") return void execute(message);
		if (message.type === "abort") return executions.get(message.id)?.abort();
		const pending = requests.get(message.id);
		if (!pending) return;
		if (message.type === "stream") return pending.stream?.(message.event);
		requests.delete(message.id);
		if (message.type === "result") pending.resolve(message.result);
		else pending.reject(new Error(message.error));
	});

	function request(command: Command, stream?: Stream) {
		return new Promise<LessonResult>((resolve, reject) => {
			if (!child.connected) return reject(new Error("DSH classroom disconnected"));
			const id = ++nextId;
			requests.set(id, { resolve, reject, stream });
			send({ id, ...command });
		});
	}

	return {
		async open({ tools: registry, ...lesson }: LessonSpec & { tools: Tool[] }, resume = false) {
			if (tools.has(lesson.sessionId)) throw new Error("Lesson is already active");
			tools.set(lesson.sessionId, new Map(registry.map(tool => [tool.name, tool])));
			try {
				return await request({
					type: "open", lesson, resume,
					tools: registry.map(({ name, description, parameters }) => ({ name, description, parameters })),
				});
			} catch (error) {
				tools.delete(lesson.sessionId);
				throw error;
			}
		},
		prompt: (sessionId: string, text: string, stream?: Stream) => request({ type: "prompt", sessionId, text }, stream),
		answer: (sessionId: string, answers: readonly Answer[], stream?: Stream) => request({ type: "answer", sessionId, answers }, stream),
		cancel: (sessionId: string) => request({ type: "cancel", sessionId }),
		async release(sessionId: string) {
			await request({ type: "release", sessionId });
			tools.delete(sessionId);
		},
		close() {
			if (child.connected) child.disconnect();
			return exited;
		},
	};
}
