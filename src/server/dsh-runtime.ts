import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PATHS } from "../../config.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { DshModel } from "../core/contracts/dsh-classroom.ts";
import { hasUnresolvedQuestion, isNeutralTailMarker } from "../core/native-messages.ts";
import type { ModelCatalogEntry } from "../core/contracts/models.ts";
import { modelsNotConfigured, ROLE_SLOT, THINKING_LEVELS } from "../core/settings.ts";
import { resolveConversationSpec, resolveRoleSpec, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import { bindDshChat, dshOwned, nativeTurnChanged, nativeTurnRunning, peerCheckpoint, releaseDshBindings, supportsDshCourse } from "./dsh-chat.ts";
import { startClassroom } from "./dsh-classroom.ts";
import type { PluginStreamRequest } from "../core/contracts/dsh-classroom.ts";
import type { PluginManagedAgentRunner, PluginModelSpec } from "../core/plugin-agents.ts";
import type { ManagedSubagentExecution } from "../agent/subagents/pi-run.ts";
import type { ModelRole } from "../../config.ts";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

interface Runtime {
	classroom: ReturnType<typeof startClassroom>;
	sessions: Map<string, { key: string; release: () => Promise<void> }>;
	opening: Set<string>;
	closing?: Promise<void>;
	catalog?: Promise<DshModel[]>;
}

const shared = globalThis as typeof globalThis & { __lhDshRuntime?: Runtime; __lhDshDesktop?: boolean };

/** The parent Electron process is the sole recipient of the native launch URL. */
export function attachDshDesktop() {
	const directory = process.env.LH_DSH_RUNTIME_DIR;
	if (shared.__lhDshDesktop || !directory || !process.send || !process.connected ||
		process.env.LH_DESKTOP_SERVER !== "1" || (process.env.LH_DESKTOP_API_SECRET?.length ?? 0) < 64) return;
	shared.__lhDshDesktop = true;
	process.on("message", async (packet: unknown) => {
		const message = packet as { channel?: string; op?: string; id?: string };
		if (message?.channel !== "lh:dsh" || message.op !== "open" || typeof message.id !== "string") return;
		let url: string | undefined;
		try {
			const runtime = shared.__lhDshRuntime ??= createRuntime(directory);
			if (!runtime.closing) url = await runtime.classroom.desktopEntry();
		} catch { /* Keep provider and launch errors inside the runtime. */ }
		if (process.connected) process.send?.({ channel: "lh:dsh", op: "entry", id: message.id, url }, () => {});
	});
}

function createRuntime(directory: string): Runtime {
	const node = process.env.LH_DSH_NODE || process.execPath;
	if (!isAbsolute(directory) || !isAbsolute(node)) throw new Error("DSH runtime paths must be absolute");
	const home = join(/* turbopackIgnore: true */ PATHS.data, "dsh", "home");
	const cwd = join(/* turbopackIgnore: true */ PATHS.data, "dsh", "workspace");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const env: NodeJS.ProcessEnv = { DSH_HOME: home, NODE_ENV: process.env.NODE_ENV };
	for (const name of [
		"PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "APPDATA", "LOCALAPPDATA",
		"DSH_AGENTS_HOME", "SHELL", "ComSpec", "PATHEXT", "ProgramFiles", "PSModulePath",
		"OPENROUTER_API_KEY", "OPENCODE_API_KEY", "DSH_TELEMETRY_DISABLED",
	]) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	const entry = join(/* turbopackIgnore: true */ directory, "worker.ts");
	const classroom = startClassroom({
		entry, cwd, node, env,
		onNativeTurn: (id, busy, result) => nativeTurnChanged(classroom, id, busy, result),
	});
	const runtime: Runtime = { classroom, sessions: new Map(), opening: new Set() };
	void classroom.exited.then(() => {
		releaseDshBindings(classroom);
		if (shared.__lhDshRuntime === runtime) {
			delete shared.__lhDshRuntime;
			if (shared.__lhDshDesktop && process.connected) process.send?.({ channel: "lh:dsh", op: "closed" }, () => {});
		}
	});
	return runtime;
}

export async function shutdownDshRuntime() {
	const runtime = shared.__lhDshRuntime;
	if (runtime) await (runtime.closing ??= runtime.classroom.close());
}

/** Concurrent picker requests share discovery. The next read sees provider changes. */
async function dshCatalog(): Promise<DshModel[]> {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir) return [];
	const runtime = shared.__lhDshRuntime ??= createRuntime(dir);
	if (runtime.closing) throw new Error("DSH is closing");
	return runtime.catalog ??= runtime.classroom.catalog().finally(() => { delete runtime.catalog; });
}

export async function dshPickerModels(): Promise<ModelCatalogEntry[]> {
	const directory = await dshCatalog();
	return directory.map(({ provider, id, name, input, efforts, contextWindow }) => {
		const supportedLevels = THINKING_LEVELS.filter(level => efforts.includes(level));
		return {
			id, name, provider, input, reasoning: efforts.length > 0,
			supportedLevels: supportedLevels.length ? supportedLevels : ["off"],
			contextWindow, maxTokens: null, cost: null,
		};
	});
}

/** Reading a course may repair a missing reply, but must never enqueue input or block offline history. */
export function recoverDshReply(record: ChatRecord) {
	if (!process.env.LH_DSH_RUNTIME_DIR || isTurnRunning(record.id)) return;
	const last = record.messages.findLast(message => !isNeutralTailMarker(message));
	if (!last?.dshInput || hasUnresolvedQuestion(record.messages)) return;
	return prepareDshChat(record);
}

/** Migration switch for server-created courses. Historical records require a separate import. */
export function prepareDshChat(record: ChatRecord): Promise<Response | undefined> | undefined {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir && shared.__lhDshRuntime?.sessions.has(record.id)) {
		return Promise.resolve(Response.json({ error: "DSH classroom is unavailable" }, { status: 503 }));
	}
	if (!dir || !supportsDshCourse(record)) return;
	return activate(record, dir);
}

function dshSelection(spec: EffectiveModelSpec) {
	const provider = spec.provider === "custom" && effectiveSettings().customProvider.baseUrl.replace(/\/+$/, "") === "https://openrouter.ai/api/v1"
		? "openrouter" : spec.provider;
	return { provider, model: spec.id, reasoningEffort: spec.thinkingLevel };
}

export async function dshTextRoute(spec: EffectiveModelSpec) {
	const selection = dshSelection(spec);
	const entry = (await dshCatalog()).find(model => model.provider === selection.provider && model.id === selection.model);
	const runtime = shared.__lhDshRuntime;
	if (!entry || !runtime || runtime.closing) throw new Error("DSH model unavailable");
	return {
		model: { provider: entry.provider, id: entry.id, contextWindow: entry.contextWindow ?? 0, maxTokens: null },
		dsh: { selection, generate: runtime.classroom.generate },
	};
}

/** Start the shared host lazily so plugins can register before desktop startup. */
export const dshManagedRunner: PluginManagedAgentRunner = {
	start(request, tools, observer) {
		const directory = process.env.LH_DSH_RUNTIME_DIR;
		if (!directory) throw new Error("DSH runtime unavailable");
		const runtime = shared.__lhDshRuntime ??= createRuntime(directory);
		if (runtime.closing) throw new Error("DSH is closing");
		return runtime.classroom.managedAgent(request, tools, observer);
	},
};

/** Resolve the DSH-managed executor for a background role of a DSH-owned course.
 * Legacy courses keep their configured Pi engines; DSH courses never fall back. */
export async function dshSubagentFor(chatId: string, role: ModelRole): Promise<ManagedSubagentExecution | undefined> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || !dshOwned(record)) return undefined;
	const directory = process.env.LH_DSH_RUNTIME_DIR;
	if (!directory) throw new Error("DSH runtime unavailable");
	const spec = resolveRoleSpec(role, stores.settingsStore.readSettings());
	if (!spec) {
		const tier = ROLE_SLOT[role];
		const envelope = modelsNotConfigured([tier]);
		throw new Error(`${envelope.error} (missing: ${tier})`);
	}
	const selection = dshSelection(spec);
	const catalog = await dshCatalog();
	const selected = catalog.find(model => model.provider === selection.provider && model.id === selection.model);
	if (!selected) throw new Error(`DSH model unavailable: ${selection.provider}/${selection.model}`);
	const runtime = shared.__lhDshRuntime;
	if (!runtime || runtime.closing) throw new Error("DSH runtime unavailable");
	return {
		model: {
			provider: selected.provider, id: selected.id,
			...(selection.reasoningEffort ? { thinkingLevel: selection.reasoningEffort as PluginModelSpec["thinkingLevel"] } : {}),
		},
		runner: {
			start(request, tools, observer) {
				return runtime.classroom.managedAgent({ ...request, isolated: true }, tools, observer);
			},
		},
	};
}

/** Raw plugin calls use DSH routing while retaining their original event contract. */
export function dshPluginRoute(input: Omit<PluginStreamRequest, "provider" | "model" | "reasoningEffort"> & {
	provider: string; model: string; reasoningEffort?: string;
}, signal: AbortSignal) {
	const runtime = shared.__lhDshRuntime;
	if (!runtime || runtime.closing) throw new Error("DSH runtime unavailable");
	return runtime.classroom.pluginStream(input, signal);
}

/** The runtime is started lazily by the same catalog path that validates the route. */
export async function dshPluginEngine(spec: PluginModelSpec, context: Context, options: SimpleStreamOptions, signal: AbortSignal) {
	const catalog = await dshCatalog();
	const selected = catalog.find(model => model.provider === spec.provider && model.id === spec.id);
	if (!selected) throw new Error(`DSH model unavailable: ${spec.provider}/${spec.id} (${catalog.length} models)`);
	return dshPluginRoute({
		provider: selected.provider, model: selected.id, ...(spec.thinkingLevel ? { reasoningEffort: spec.thinkingLevel } : {}),
		systemPrompt: context.systemPrompt, messages: context.messages,
		tools: context.tools?.map(({ name, description, parameters }) => ({ name, description, parameters: parameters as Record<string, unknown> })),
		options: {
			...(options.temperature === undefined ? {} : { temperature: options.temperature }),
			...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
			...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
		},
	}, signal);
}

export async function forkDshCourse(chatId: string, view: string) {
	const directory = process.env.LH_DSH_RUNTIME_DIR;
	const before = peerCheckpoint(chatId, view);
	if (!before || !directory) return;
	if (stores.chatStore.getChat(chatId)?.createdAt !== before.createdAt) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}
	// Copy learning state only. Billed steps, active jobs and provider credentials belong to the parent.
	const child = stores.chatStore.createChat(before.title, undefined, before);
	const failure = await activate(child, directory, chatId);
	if (failure) {
		stores.chatStore.deleteChat(child.id);
		return failure;
	}
	return child.id;
}

async function activate(record: ChatRecord, directory: string, forkFrom?: string): Promise<Response | undefined> {
	const { id } = record;
	const settings = effectiveSettings();
	const spec = resolveConversationSpec(record.settings, settings.models.strong);
	if (!spec) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	const model = dshSelection(spec);
	const key = JSON.stringify([model, settings.agent.tools, settings.agent.prompts]);
	try {
		const runtime = shared.__lhDshRuntime ??= createRuntime(directory);
		if (runtime.closing) return Response.json({ error: "DSH is closing" }, { status: 503 });
		if (runtime.opening.has(id) || isTurnRunning(id) || nativeTurnRunning(id)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		const prior = runtime.sessions.get(id);
		if (prior?.key === key) return;
		runtime.opening.add(id);
		try {
			if (prior) {
				await prior.release();
				runtime.sessions.delete(id);
			}
			const release = await bindDshChat(runtime.classroom, id, model, forkFrom);
			runtime.sessions.set(id, { key, release });
		} finally {
			runtime.opening.delete(id);
		}
	} catch (error) {
		if (process.env.LH_DSH_DEBUG === "1") {
			console.error("[lh-dsh] session open failed", error instanceof Error ? error.stack ?? error.message : error);
		}
		return Response.json({ error: "Could not open the DSH session. Check the runtime and model settings." }, { status: 503 });
	}
}
