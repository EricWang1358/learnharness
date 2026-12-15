import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { WebEntryUrl } from "@deepseek-ai/dsh-host-webserver";
import type { DshModel, FromApplication, FromHost, LessonSpec, StreamUpdate, TeachingResult } from "../../src/core/contracts/dsh-classroom.ts";
import { ManagedCheckpoints } from "./managed-checkpoints.ts";
import type { ManagedRun } from "./managed-agent.ts";
import { startHost } from "./host.ts";

if (!process.send) throw new Error("DSH classroom requires a private IPC channel");
const privatePractice = process.env.LH_DSH_PRIVATE_PRACTICE === "1";
if (privatePractice) process.umask(0o077);
const host = startHost(privatePractice ? undefined
	: (sessionId, busy, result) => send({ type: "native-turn", sessionId, busy, result }), privatePractice);
type ActiveLesson = Awaited<ReturnType<Awaited<typeof host>["openLesson"]>>;
const lessons = new Map<string, ActiveLesson>();
const calls = new Map<number, PromiseWithResolvers<TeachingResult>>();
const generations = new Map<number, AbortController>();
const managed = new Map<number, ManagedRun>();
const checkpoints = new ManagedCheckpoints();
let nextCall = 0;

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
	if (type === "desktop-entry") {
		const origin = ctx.webServer.getOrigin();
		const entries: WebEntryUrl[] = [];
		ctx.emit(ctx.webServer, "webserver/entry-url", origin, entries);
		const entry = entries.find(item => item.open && new URL(item.url).origin === origin);
		if (!entry) throw new Error("DSH client unavailable");
		send({ type, id, url: entry.url });
		return;
	}
	if (type === "catalog") {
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
		const { sessionId, instructions, model, practice } = message.lesson;
		if (!!practice !== privatePractice) throw new Error("Wrong DSH classroom profile");
		const spec = {
			sessionId, instructions, practice,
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
		case "answer": text = await lesson.answer(message.answers, stream, message.followup); break;
		case "cancel": lesson.cancel(); break;
		case "release":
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
		});
	});
});

process.once("disconnect", async () => {
	for (const controller of generations.values()) controller.abort();
	for (const call of calls.values()) call.reject(new Error("Classroom disconnected"));
	await (await host).close();
});
