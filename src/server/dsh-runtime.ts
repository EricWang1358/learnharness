import { isDeepStrictEqual } from "node:util";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PATHS } from "../../config.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { DshModel } from "../core/contracts/dsh-classroom.ts";
import { hasUnresolvedQuestion, isNeutralTailMarker } from "../core/native-messages.ts";
import type { ModelCatalogEntry } from "../core/contracts/models.ts";
import { modelsNotConfigured, ROLE_SLOT, THINKING_LEVELS } from "../core/settings.ts";
import { resolveConversationSpec, resolveRoleSpec, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import { bindDshChat, dshOwned, handleDshChat, nativeTurnChanged, nativeTurnRunning, peerCheckpoint, releaseDshBindings, supportsDshCourse, type LegacyDshHandoff } from "./dsh-chat.ts";
import { boundedDshLegacyContext, dshTextInputId } from "./dsh-legacy-history.ts";
import { COMPACTION_RESERVE_TOKENS } from "../core/compaction.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { isChatExtractionRunning } from "../agent/subagents/extraction.ts";
import type { TurnInput } from "../core/input-events.ts";
import type { SideChatService } from "./side-chat.ts";
import { compactionInFlight } from "./compaction.ts";
import { claimPreparingTurn } from "./turn-preparation.ts";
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

/** A historical course may only cross on an identified learner send.
 * A GET, recovery, wake, or command from an older client cannot enter here.
 * Recheck persisted state after every asynchronous preparation, then use the
 * same liveness owner for the original write-ahead turn. */
export async function startLegacyDshTurn(record: ChatRecord, input: TurnInput, side: Pick<SideChatService, "snapshot">, view?: string): Promise<Response | undefined> {
	const directory = process.env.LH_DSH_RUNTIME_DIR;
	if (!directory || input.type !== "text" || !dshTextInputId(input) || input.images?.length) return;
	const context = boundedDshLegacyContext(record);
	if (!context) return;
	const { id } = record;
	const outstanding = () => side.snapshot(id).length > 0 || stores.jobStore.listJobs(id).length > 0 ||
		compactionInFlight(id) || isChatExtractionRunning(id);
	if (outstanding()) return;
	const selected = () => resolveConversationSpec(stores.chatStore.getChat(id)?.settings, effectiveSettings().models.strong);
	const spec = selected();
	if (!spec || isSubscriptionProvider(spec.provider) || spec.provider === ANTIGRAVITY_PROVIDER || spec.provider === CLAUDE_CODE_PROVIDER) return;
	const claim = claimPreparingTurn(id);
	if (!claim) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	const legacy = { claim, context };
	const model = dshSelection(spec);
	let opening: { runtime: Runtime; release: () => Promise<void> } | undefined;
	let accepted = false;
	const stillCurrent = () => claim.isCurrent() && !claim.signal.aborted && !outstanding() &&
		isDeepStrictEqual(stores.chatStore.getChat(id), record) && isDeepStrictEqual(selected(), spec) &&
		process.env.LH_DSH_RUNTIME_DIR === directory;
	try {
		const catalog = await dshCatalog();
		const entry = catalog.find(modelInfo => modelInfo.provider === model.provider && modelInfo.id === model.model);
		if (!entry) return Response.json({ error: "The selected model is not available in the DSH runtime. The original lesson has been kept." }, { status: 503 });
		// Unknown/small window: leave the course on its original engine
		// rather than assume a safe prompt budget for the extra context.
		if (!entry.contextWindow || Buffer.byteLength(context) + Buffer.byteLength(input.text) + COMPACTION_RESERVE_TOKENS > entry.contextWindow) return;
		if (!stillCurrent()) return Response.json({ error: "The lesson changed during DSH preparation. Try again." }, { status: 409 });
		const failure = await activate(record, directory, undefined, legacy);
		if (failure) return failure;
		const runtime = shared.__lhDshRuntime;
		const binding = runtime?.sessions.get(id);
		if (!runtime || !binding) throw new Error("DSH runtime closed during preparation");
		opening = { runtime, release: binding.release };
		if (!stillCurrent()) return Response.json({ error: "The lesson changed during DSH preparation. Try again." }, { status: 409 });
		const response = handleDshChat(record, input, side, view, legacy);
		if (!response) throw new Error("DSH binding was unavailable after opening");
		accepted = response.ok;
		return response;
	} catch (error) {
		if (process.env.LH_DSH_DEBUG === "1") console.error("[lh-dsh] legacy lesson preparation failed:", error);
		return Response.json({ error: "Could not prepare the DSH lesson. The original history has been kept." }, { status: 503 });
	} finally {
		if (!accepted) {
			claim.finish();
			if (opening && opening.runtime.sessions.get(id)?.release === opening.release) {
				opening.runtime.sessions.delete(id);
				await opening.release().catch(() => undefined);
			}
		}
	}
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
	if (role === "pdfReader" && !selected.input.includes("image")) {
		throw new Error("Choose an image-capable Vision model for the DSH PDF reader.");
	}
	const runtime = shared.__lhDshRuntime;
	if (!runtime || runtime.closing) throw new Error("DSH runtime unavailable");
	return {
		input: selected.input,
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

async function activate(record: ChatRecord, directory: string, forkFrom?: string, legacy?: LegacyDshHandoff): Promise<Response | undefined> {
	const { id } = record;
	const settings = effectiveSettings();
	const spec = resolveConversationSpec(record.settings, settings.models.strong);
	if (!spec) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	const model = dshSelection(spec);
	const key = JSON.stringify([model, settings.agent.tools, settings.agent.prompts]);
	try {
		const runtime = shared.__lhDshRuntime ??= createRuntime(directory);
		if (runtime.closing) return Response.json({ error: "DSH is closing" }, { status: 503 });
		if (runtime.opening.has(id) || (legacy ? !legacy.claim.isCurrent() || legacy.claim.signal.aborted : isTurnRunning(id)) || nativeTurnRunning(id)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		const prior = runtime.sessions.get(id);
		if (legacy && prior) return Response.json({ error: "The DSH session has already been opened." }, { status: 409 });
		if (prior?.key === key) return;
		runtime.opening.add(id);
		try {
			if (prior) {
				await prior.release();
				runtime.sessions.delete(id);
			}
			const release = await bindDshChat(runtime.classroom, id, model, forkFrom, legacy);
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
