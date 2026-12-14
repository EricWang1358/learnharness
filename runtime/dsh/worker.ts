import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { FromApplication, FromHost, StreamUpdate } from "../../src/core/contracts/dsh-classroom.ts";
import { startHost } from "./host.ts";

if (!process.send) throw new Error("DSH classroom requires a private IPC channel");
const host = startHost();
type ActiveLesson = Awaited<ReturnType<Awaited<typeof host>["openLesson"]>>;
const lessons = new Map<string, ActiveLesson>();
type ToolResult = { text: string; waitForAnswer: boolean };
const calls = new Map<number, PromiseWithResolvers<ToolResult>>();
let nextCall = 0;

function send(message: FromHost) {
	if (process.connected) process.send!(message);
}

async function execute(sessionId: string, name: string, callId: string, input: unknown, signal: AbortSignal) {
	signal.throwIfAborted();
	if (!process.connected) throw new Error("Classroom disconnected");
	const id = ++nextCall;
	const pending = Promise.withResolvers<ToolResult>();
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
	if (type === "tool-result") {
		calls.get(id)?.resolve({ text: message.text, waitForAnswer: message.waitForAnswer });
		return;
	}
	if (type === "tool-error") {
		calls.get(id)?.reject(new Error(message.error));
		return;
	}
	const { openLesson } = await host;
	if (type === "open") {
		const { sessionId, instructions, model } = message.lesson;
		const lesson = await openLesson({
			sessionId, instructions,
			model: { ...model, reasoningEffort: model.reasoningEffort ? ReasoningEffortId(model.reasoningEffort) : undefined },
			tools: message.tools.map(tool => ({
				...tool,
				execute: (callId, input, signal) => execute(sessionId, tool.name, callId, input, signal),
			})),
		}, message.resume);
		lessons.set(sessionId, lesson);
		send({ type: "result", id, result: { text: "", questions: lesson.questions } });
		return;
	}
	const lesson = lessons.get(message.sessionId);
	if (!lesson) throw new Error("Lesson is not active");
	const stream = (event: StreamUpdate) => send({ type: "stream", id, event });
	let text = "";
	switch (type) {
		case "prompt": text = await lesson.prompt(message.input, stream); break;
		case "answer": text = await lesson.answer(message.answers, stream); break;
		case "cancel": lesson.cancel(); break;
		case "release":
			await lesson.close();
			lessons.delete(message.sessionId);
			break;
	}
	send({ type: "result", id, result: { text, questions: lesson.questions } });
}

process.on("message", (message: FromApplication) => {
	void receive(message).catch(error => send({
		type: "error", id: message.id, error: error instanceof Error ? error.message : "Classroom request failed",
	}));
});

process.once("disconnect", async () => {
	for (const call of calls.values()) call.reject(new Error("Classroom disconnected"));
	await (await host).close();
});
