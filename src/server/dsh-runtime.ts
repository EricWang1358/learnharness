import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PATHS } from "../../config.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { DshModel } from "../core/contracts/dsh-classroom.ts";
import { hasUnresolvedQuestion, isNeutralTailMarker } from "../core/native-messages.ts";
import type { ModelCatalogEntry } from "../core/contracts/models.ts";
import { modelsNotConfigured, ROLE_SLOT, THINKING_LEVELS } from "../core/settings.ts";
import { resolveConversationSpec, resolveRoleSpec, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import { bindDshChat, dshLegacyGateHeld, dshOwned, handleDshChat, nativeTurnChanged, nativeTurnRunning, peerCheckpoint, pendingLegacyDshInput, releaseDshBindings, repairLegacyDshReply, supportsDshCourse, unconfirmedLegacyReply, writeLegacyInput, type LegacyDshHandoff } from "./dsh-chat.ts";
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
import { PREVIOUS_PRACTICE_READ_ONLY, previousPracticeReadOnly, privatePracticeRequired } from "./dsh-practice.ts";

interface Runtime {
	classroom: ReturnType<typeof startClassroom>;
	sessions: Map<string, { key: string; release: () => Promise<void> }>;
	opening: Set<string>;
	closing?: Promise<void>;
	catalog?: Promise<DshModel[]>;
}

const shared = globalThis as typeof globalThis & { __lhDshRuntime?: Runtime; __lhDshPracticeRuntime?: Runtime; __lhDshDesktop?: boolean };

export function tauriRequiresDsh() {
	// The product marker selects strict routing even when setup is broken.
	return process.env.LH_TAURI_SERVICE_BRIDGE === "1";
}

function trustedTauriBridge() {
	return tauriRequiresDsh() && process.env.LH_DESKTOP_SERVER === "1"
		&& /^[a-f0-9]{64}$/.test(process.env.LH_DESKTOP_API_SECRET ?? "");
}

/** Admission only: do not open a session or touch an unowned transcript. */
export function tauriDshCourseRefusal(record: ChatRecord) {
	if (!tauriRequiresDsh() || record.kind === "practice") return;
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	let runtimePresent = false;
	if (trustedTauriBridge() && dir && isAbsolute(dir)) {
		try { runtimePresent = statSync(join(/* turbopackIgnore: true */ dir, "worker.ts"), { throwIfNoEntry: false })?.isFile() === true; }
		catch { /* An unreadable installation is unavailable too. */ }
	}
	if (!runtimePresent) return Response.json({ error: "DSH classroom is unavailable" }, { status: 503 });
	if (!supportsDshCourse(record)) return Response.json({
		error: "This previous course is read-only. Start a new course to continue.",
	}, { status: 409 });
}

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

function createRuntime(directory: string, privatePractice = false): Runtime {
	const node = process.env.LH_DSH_NODE || process.execPath;
	if (!isAbsolute(directory) || !isAbsolute(node)) throw new Error("DSH runtime paths must be absolute");
	const providerHome = join(/* turbopackIgnore: true */ PATHS.data, "dsh", "home");
	const home = privatePractice ? join(/* turbopackIgnore: true */ PATHS.data, "dsh", "practice-home") : providerHome;
	const cwd = join(/* turbopackIgnore: true */ PATHS.data, "dsh", privatePractice ? "practice-workspace" : "workspace");
	if (privatePractice) mkdirSync(providerHome, { recursive: true });
	mkdirSync(home, { recursive: true, ...(privatePractice ? { mode: 0o700 } : {}) });
	mkdirSync(cwd, { recursive: true, ...(privatePractice ? { mode: 0o700 } : {}) });
	const env: NodeJS.ProcessEnv = { DSH_HOME: home, NODE_ENV: process.env.NODE_ENV };
	if (privatePractice) {
		const root = realpathSync(join(PATHS.data, "dsh"));
		if (realpathSync(home) !== join(root, "practice-home") || realpathSync(cwd) !== join(root, "practice-workspace") ||
			realpathSync(providerHome) !== join(root, "home")) throw new Error("Unexpected practice runtime paths");
		env.LH_DSH_PRIVATE_PRACTICE = "1";
		env.LH_DSH_PROVIDER_HOME = join(root, "home");
	}
	for (const name of [
		"PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "APPDATA", "LOCALAPPDATA",
		"DSH_AGENTS_HOME", "SHELL", "ComSpec", "PATHEXT", "ProgramFiles", "PSModulePath",
		"OPENROUTER_API_KEY", "OPENCODE_API_KEY", "DSH_TELEMETRY_DISABLED",
	]) {
		const value = process.env[name];
		if (value !== undefined && (!privatePractice || name !== "DSH_AGENTS_HOME")) env[name] = value;
	}
	const entry = join(/* turbopackIgnore: true */ directory, "worker.ts");
	const classroom = startClassroom({
		entry, cwd, node, env,
		onNativeTurn: privatePractice ? undefined : (id, busy, result) => nativeTurnChanged(classroom, id, busy, result),
	});
	const runtime: Runtime = { classroom, sessions: new Map(), opening: new Set() };
	void classroom.exited.then(() => {
		releaseDshBindings(classroom);
		if (shared.__lhDshPracticeRuntime === runtime) delete shared.__lhDshPracticeRuntime;
		if (shared.__lhDshRuntime === runtime) {
			delete shared.__lhDshRuntime;
			if (shared.__lhDshDesktop && process.connected) process.send?.({ channel: "lh:dsh", op: "closed" }, () => {});
		}
	});
	return runtime;
}

export async function shutdownDshRuntime() {
	await Promise.all([shared.__lhDshRuntime, shared.__lhDshPracticeRuntime].map(runtime =>
		runtime && (runtime.closing ??= runtime.classroom.close())));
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

function legacySourceHash(record: ChatRecord, inputId: string, text: string, prefix = record.messages.length) {
	return createHash("sha256").update(JSON.stringify([
		record.id, record.createdAt, record.kind ?? "teach", record.messages.slice(0, prefix), inputId, text,
	])).digest("hex");
}

async function recoverFirstLegacyReply(record: ChatRecord, inputId: string, directory: string) {
	try {
		const runtime = shared.__lhDshRuntime ??= createRuntime(directory);
		if (runtime.closing || runtime.opening.has(record.id) || isTurnRunning(record.id)) return false;
		const start = record.messages.findIndex(message => message.id === inputId && message.dshInput);
		const input = record.messages[start];
		if (start <= 0 || input?.role !== "user" || typeof input.content !== "string") return false;
		const result = await runtime.classroom.recoverLegacy(record.id, inputId, legacySourceHash(record, inputId, input.content, start));
		if (shared.__lhDshRuntime !== runtime || runtime.closing || process.env.LH_DSH_RUNTIME_DIR !== directory) return false;
		return repairLegacyDshReply(record, result);
	} catch {
		return false;
	}
}

/** Reading a course may repair a missing reply, but must never enqueue input or block offline history. */
export function recoverDshReply(record: ChatRecord) {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir || isTurnRunning(record.id)) return;
	const last = record.messages.findLast(message => !isNeutralTailMarker(message));
	if (!last?.dshInput || hasUnresolvedQuestion(record.messages) || tauriDshCourseRefusal(record)) return;
	const pending = pendingLegacyDshInput(record);
	if (pending) return recoverFirstLegacyReply(record, pending, dir);
	return prepareDshChat(record);
}

/** Migration switch for server-created courses. Historical records require a separate import. */
export function prepareDshChat(record: ChatRecord): Promise<Response | undefined> | undefined {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (privatePracticeRequired(record)) {
		if (!dir || !trustedTauriBridge()) return Promise.resolve(Response.json({ error: "Private DSH practice is unavailable" }, { status: 503 }));
		if (previousPracticeReadOnly(record)) return Promise.resolve(Response.json({
			error: PREVIOUS_PRACTICE_READ_ONLY,
		}, { status: 409 }));
		return activate(record, dir, undefined, true);
	}
	const blocked = tauriDshCourseRefusal(record);
	if (blocked) return Promise.resolve(blocked);
	if (!dir && shared.__lhDshRuntime?.sessions.has(record.id)) {
		return Promise.resolve(Response.json({ error: "DSH classroom is unavailable" }, { status: 503 }));
	}
	if (!dir || !supportsDshCourse(record)) return;
	const pending = pendingLegacyDshInput(record);
	if (pending) return (async () => {
		if (isTurnRunning(record.id)) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		if (!await recoverFirstLegacyReply(record, pending, dir)) return unconfirmedLegacyReply();
		const current = stores.chatStore.getChat(record.id);
		if (!current || current.createdAt !== record.createdAt || pendingLegacyDshInput(current)) return unconfirmedLegacyReply();
		return activate(current, dir);
	})();
	return activate(record, dir);
}

/** A historical course may only cross on an identified learner send.
 * A GET, recovery, wake, or command from an older client cannot enter here.
 * Recheck persisted state after every asynchronous preparation, then use the
 * same liveness owner for the original write-ahead turn. */
export async function startLegacyDshTurn(record: ChatRecord, input: TurnInput, side: Pick<SideChatService, "snapshot">, view?: string): Promise<Response | undefined> {
	// Do not convert new legacy courses by default: DSH does not yet preserve
	// first-turn native admission across Host restarts. Existing receipts and
	// DSH-owned courses must still use their existing recovery and turn paths.
	if (process.env.LH_DSH_LEGACY_HANDOFF_EXPERIMENTAL !== "1") return;
	const directory = process.env.LH_DSH_RUNTIME_DIR;
	if (!directory || input.type !== "text" || input.images?.length) return;
	const inputId = dshTextInputId(input);
	const context = boundedDshLegacyContext(record);
	if (!inputId || !context) return;
	const { id } = record;
	const outstanding = () => side.snapshot(id).length > 0 || stores.jobStore.listJobs(id).length > 0 ||
		compactionInFlight(id) || isChatExtractionRunning(id);
	if (outstanding()) return;
	const selected = () => resolveConversationSpec(stores.chatStore.getChat(id)?.settings, effectiveSettings().models.strong);
	const spec = selected();
	if (!spec || isSubscriptionProvider(spec.provider) || spec.provider === ANTIGRAVITY_PROVIDER || spec.provider === CLAUDE_CODE_PROVIDER) return;
	const claim = claimPreparingTurn(id);
	if (!claim) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });

	const reservation = { sessionId: id, inputId, sourceHash: legacySourceHash(record, inputId, input.text), token: randomUUID() };
	const model = dshSelection(spec);
	const settingsKey = () => {
		const settings = effectiveSettings();
		return JSON.stringify([dshSelection(spec), settings.agent.tools, settings.agent.prompts]);
	};
	const key = settingsKey();
	let runtime: Runtime | undefined;
	let opening = false;
	let reserved = false;
	let accepted = false;
	const changed = () => Response.json({ error: "The lesson changed during DSH preparation. Try again." }, { status: 409 });
	const currentOwner = () => claim.isCurrent() && !claim.signal.aborted && runtime !== undefined &&
		runtime === shared.__lhDshRuntime && !runtime.closing && process.env.LH_DSH_RUNTIME_DIR === directory;
	const unchangedSettings = () => isDeepStrictEqual(selected(), spec) && settingsKey() === key;
	try {
		// Capture the exact worker before any asynchronous discovery.
		runtime = shared.__lhDshRuntime ??= createRuntime(directory);
		const catalog = await dshCatalog();
		if (!currentOwner() || !unchangedSettings() || outstanding() || !isDeepStrictEqual(stores.chatStore.getChat(id), record)) return changed();
		const entry = catalog.find(modelInfo => modelInfo.provider === model.provider && modelInfo.id === model.model);
		if (!entry) return Response.json({ error: "The selected model is not available in the DSH runtime. The original lesson has been kept." }, { status: 503 });
		// Do not guess a prompt budget when the provider doesn't report it.
		if (!entry.contextWindow || Buffer.byteLength(context) + Buffer.byteLength(input.text) + COMPACTION_RESERVE_TOKENS > entry.contextWindow) return;
		if (runtime.opening.has(id) || runtime.sessions.has(id) || nativeTurnRunning(id)) return changed();
		runtime.opening.add(id);
		opening = true;

		// Reserve without publishing or flushing. In particular, an app
		// write failure here can close the lease without a ghost Session.
		reserved = true;
		await runtime.classroom.reserveLegacy(reservation, model);
		if (!currentOwner() || !unchangedSettings() || outstanding() || !isDeepStrictEqual(stores.chatStore.getChat(id), record)) return changed();
		let messages: LegacyDshHandoff["messages"];
		try {
			messages = writeLegacyInput(record, input, reservation);
		} catch {
			return Response.json({ error: "Your input could not be saved. Please try again." }, { status: 500 });
		}

		const legacy: LegacyDshHandoff = {
			claim, reservation, context, messages,
			isCurrent() {
				const current = stores.chatStore.getChat(id);
				return currentOwner() && !!current && current.createdAt === record.createdAt && current.kind === record.kind &&
					isDeepStrictEqual(current.messages, messages) &&
					(accepted || (!outstanding() && unchangedSettings()));
			},
		};
		if (!legacy.isCurrent()) return unconfirmedLegacyReply();
		const release = await bindDshChat(runtime.classroom, id, model, undefined, legacy);
		runtime.sessions.set(id, { key, release });
		if (!legacy.isCurrent()) return unconfirmedLegacyReply();
		const response = handleDshChat(record, input, side, view, legacy);
		if (!response) return unconfirmedLegacyReply();
		accepted = response.ok;
		return response;
	} catch (error) {
		if (process.env.LH_DSH_DEBUG === "1") console.error("[lh-dsh] legacy lesson preparation failed:", error);
		return Response.json({ error: "Could not prepare the DSH lesson. The original history has been kept." }, { status: 503 });
	} finally {
		// Discard is token-specific and does not release a lease which the
		// worker already consumed for publication. Keep the claim until the
		// close acknowledgement makes a pre-write failure safely retryable.
		if (!accepted && reserved && runtime) await runtime.classroom.discardLegacy(reservation).catch(() => undefined);
		if (opening) runtime?.opening.delete(id);
		if (!accepted) claim.finish();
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
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.createdAt !== before.createdAt) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}
	const blocked = tauriDshCourseRefusal(record);
	if (blocked) return blocked;
	// Copy learning state only. Billed steps, active jobs and provider credentials belong to the parent.
	const child = stores.chatStore.createChat(before.title, undefined, before);
	const failure = await activate(child, directory, chatId);
	if (failure) {
		stores.chatStore.deleteChat(child.id);
		return failure;
	}
	return child.id;
}

async function activate(record: ChatRecord, directory: string, forkFrom?: string, privatePractice = false): Promise<Response | undefined> {
	const { id } = record;
	const settings = effectiveSettings();
	const spec = resolveConversationSpec(record.settings, settings.models.strong);
	if (!spec) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	const model = dshSelection(spec);
	const key = JSON.stringify([model, settings.agent.tools, settings.agent.prompts]);
	try {
		const runtime = privatePractice ? (shared.__lhDshPracticeRuntime ??= createRuntime(directory, true))
			: (shared.__lhDshRuntime ??= createRuntime(directory));
		if (runtime.closing) return Response.json({ error: "DSH is closing" }, { status: 503 });
		if (runtime.opening.has(id) || isTurnRunning(id) || nativeTurnRunning(id)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		const prior = runtime.sessions.get(id);
		if (prior?.key === key && !dshLegacyGateHeld(id)) return;
		runtime.opening.add(id);
		try {
			if (prior) {
				await prior.release();
				runtime.sessions.delete(id);
			}
			const release = await bindDshChat(runtime.classroom, id, model, forkFrom, undefined, privatePractice);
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
