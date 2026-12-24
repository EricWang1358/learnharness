import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import { courses, classroomDesktop, checkedRoot, spaceForCourse, CourseError } from "./dsh-workspaces.ts";
import { isAccess, chooseLane, type AccessLevel, type AssistantKind, type AssistantModel } from "../core/dsh-workspace.ts";
import { activeProblemOccurrenceOf, pendingQuestionOf } from "../core/native-messages.ts";
import { deepSeekOffPeak, dshQuote } from "./dsh-prices.ts";
import { DshLiveReply } from "./dsh-live-reply.ts";
import { startCreator, updateCreator, endCreator } from "./dsh-interlude.ts";
import { receiveWorkspaceEvent, clearWorkspaceApprovals, changed } from "./dsh-activity.ts";
import { AssistantQueue } from "./dsh-assistants.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { DshModel, LessonSpec } from "../core/contracts/dsh-classroom.ts";
import { hasUnresolvedQuestion, isNeutralTailMarker } from "../core/native-messages.ts";
import type { ModelCatalogEntry } from "../core/contracts/models.ts";
import { modelsNotConfigured, ModelsNotConfiguredError, ROLE_SLOT, THINKING_LEVELS } from "../core/settings.ts";
import { graphToolsEnabled, resolveConversationSpec, resolveModelSpec, resolveRoleSpec, type EffectiveModelSpec } from "../core/settings-resolution.ts";
import { bindDshChat, dshLegacyGateHeld, dshOwned, handleDshChat, nativeTurnChanged, nativeTurnRunning, peerCheckpoint, pendingDshHandoff, pendingLegacyDshInput, releaseDshBindings, repairLegacyDshReply, supportsDshCourse, unconfirmedLegacyReply, writeLegacyInput, type LegacyDshHandoff } from "./dsh-chat.ts";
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
import type { DshProviderEdit } from "../core/contracts/dsh-classroom.ts";
import type { PluginStreamRequest } from "../core/contracts/dsh-classroom.ts";
import type { PluginManagedAgentRunner, PluginModelSpec } from "../core/plugin-agents.ts";
import type { ManagedSubagentExecution } from "../agent/subagents/pi-run.ts";
import type { ModelRole } from "../../config.ts";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { desktopAPIAuthorized, privateDshBetaRequested, subscriptionRequestOrigin } from "./desktop-access.ts";
import { PREVIOUS_PRACTICE_READ_ONLY, previousPracticeReadOnly, privatePracticeRequired } from "./dsh-practice.ts";
import { privateDshBetaOwnsCourse, privateDshBetaRuntimePresent } from "./private-dsh-beta.ts";
import { createOwnedDshModelSelection } from "./dsh-product-model-selection.ts";
import {
	parseProductDshChoices, productDshModelSelection, productDshModelStatus, sameProductDshChoice, type ProductDshChoice,
} from "../core/dsh-product-model.ts";

interface Runtime {
	classroom: ReturnType<typeof startClassroom>;
	exactPrivateBeta: boolean;
	privateBetaWorker?: { directory: string; node: string };
	productReady?: boolean;
	productEditing?: boolean;
	sessions: Map<string, { key: string; release: () => Promise<void> }>;
	opening: Set<string>;
	closing?: Promise<void>;
	catalog?: Promise<DshModel[]>;
}

const shared = globalThis as typeof globalThis & { __lhDshRuntime?: Runtime; __lhDshPracticeRuntime?: Runtime; __lhDshDesktop?: boolean; __lhDshAssistants?: AssistantQueue };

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
	if (classroomDesktop()) assistantQueue();
	process.on("message", async (packet: unknown) => {
		const message = packet as { channel?: string; op?: string; id?: string; space?: string };
		if (message?.channel !== "lh:dsh" || message.op !== "open" || typeof message.id !== "string") return;
		let url: string | undefined;
		try {
			const runtime = shared.__lhDshRuntime ??= createRuntime(directory);
			let root: string | undefined;
			if (classroomDesktop() && message.space) {
				const space = courses.read().spaces.find(s => s.id === message.space);
				if (!space) throw new CourseError("工作区不存在。");
				root = checkedRoot(space.root);
			}
			if (!runtime.closing) {
				if (classroomDesktop()) {
					const slot = stores.settingsStore.readSettings()?.models?.strong;
					// Existing installations may have chosen a classroom model before
					// the native view existed. Never replace a separate explicit choice.
					if (slot?.model) await syncDshPrimary(slot, true).catch(() => undefined);
				}
				url = await runtime.classroom.desktopEntry(root, stores.settingsStore.readSettings()?.general?.uiLanguage ?? "zh");
			}
		} catch { /* Keep provider and launch errors inside the runtime. */ }
		if (process.connected) process.send?.({ channel: "lh:dsh", op: "entry", id: message.id, url }, () => {});
	});
}

/** Launch facts only. The Beta route must authenticate its own request and owner. */
function privateBetaDshDirectory() {
	const directory = process.env.LH_DSH_RUNTIME_DIR;
	const node = process.env.LH_DSH_NODE;
	if (process.env.NODE_ENV !== "production" || process.env.LH_WINDOWS_PRIVATE_DSH_BETA !== "1" ||
		tauriRequiresDsh() || process.env.LH_DESKTOP_SERVER !== "1" || !process.send || !process.connected ||
		!directory || !isAbsolute(directory) || !node || !isAbsolute(node)) return;
	return directory;
}

function ownedPrivateBetaListener() {
	const directory = privateBetaDshDirectory();
	const node = process.env.LH_DSH_NODE;
	if (!directory || !node || process.env.LH_TAURI_SERVICE_BRIDGE !== undefined ||
		process.env.HOSTNAME !== "127.0.0.1" || !/^[a-f0-9]{64}$/u.test(process.env.LH_DESKTOP_API_SECRET ?? "")) return;
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("learnharness.private-beta-owned-listener.v1"));
	const listener: unknown = descriptor?.value;
	if (!descriptor || descriptor.configurable || descriptor.writable || typeof listener !== "function") return;
	const port: unknown = listener();
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65_535 ||
		process.env.PORT !== String(port) || process.env.__NEXT_PRIVATE_ORIGIN !== `http://127.0.0.1:${port}` ||
		!privateDshBetaRuntimePresent()) return;
	return { directory, node, listener, port };
}

/**
 * Bind the existing exact worker and the same owned listener before and
 * after reading its entry. Not an HTTP capability or a launcher: this
 * cannot start/replace a worker. The upstream launch token is not single-use.
 */
export async function readOwnedPrivateBetaDshDesktopEntryLease(signal: AbortSignal) {
	const unavailable = () => new Error("Native DSH entry unavailable");
	try {
		if (signal.aborted) throw unavailable();
		const owner = ownedPrivateBetaListener();
		const runtime = shared.__lhDshRuntime;
		if (!owner || !runtime?.exactPrivateBeta || runtime.closing ||
			runtime.privateBetaWorker?.directory !== owner.directory || runtime.privateBetaWorker.node !== owner.node) throw unavailable();
		const { peerLost } = runtime.classroom;
		if (peerLost.aborted) throw unavailable();
		const entry = await runtime.classroom.privateBetaDesktopEntry(AbortSignal.any([signal, peerLost]));
		const current = ownedPrivateBetaListener();
		if (!signal.aborted && !peerLost.aborted && current?.listener === owner.listener && current.port === owner.port &&
			current.directory === owner.directory && current.node === owner.node &&
			shared.__lhDshRuntime === runtime && !runtime.closing && entry.origin !== `http://127.0.0.1:${owner.port}`) return { entry, peerLost };
	} catch { /* Keep unexpected SDK/profile details inside the private host. */ }
	throw unavailable();
}

export async function readOwnedPrivateBetaDshDesktopEntry(signal: AbortSignal) {
	return (await readOwnedPrivateBetaDshDesktopEntryLease(signal)).entry;
}

function createRuntime(directory: string, privatePractice = false): Runtime {
	const node = process.env.LH_DSH_NODE || process.execPath;
	if (!isAbsolute(directory) || !isAbsolute(node)) throw new Error("DSH runtime paths must be absolute");
	const exactPrivateBeta = !privatePractice && privateBetaDshDirectory() === directory;
	const protectedCourse = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
	if (protectedCourse) {
		const owner = ownedPrivateBetaListener();
		if (!exactPrivateBeta || owner?.directory !== directory || owner.node !== node) {
			throw new Error("The private product DSH runtime could not verify its owner.");
		}
	}
	const providerHome = join(/* turbopackIgnore: true */ PATHS.data, "dsh", "home");
	const home = privatePractice ? join(/* turbopackIgnore: true */ PATHS.data, "dsh", "practice-home") : providerHome;
	const cwd = join(/* turbopackIgnore: true */ PATHS.data, "dsh", privatePractice ? "practice-workspace" : "workspace");
	if (privatePractice) mkdirSync(providerHome, { recursive: true });
	mkdirSync(home, { recursive: true, ...(privatePractice ? { mode: 0o700 } : {}) });
	mkdirSync(cwd, { recursive: true, ...(privatePractice ? { mode: 0o700 } : {}) });
	const env: NodeJS.ProcessEnv = { DSH_HOME: home, NODE_ENV: process.env.NODE_ENV };
	if (!exactPrivateBeta && !protectedCourse && !privatePractice && process.env.LH_DSH_DESKTOP_PROVIDERS === "1") {
		env.LH_DSH_DESKTOP_PROVIDERS = "1";
		if (process.env.DSH_HOME) env.LH_DSH_IMPORT_HOME = process.env.DSH_HOME;
		if (process.env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
	}
	// Only this verified product process requests the new restricted
	// course composition. The worker also requires the exact private mode.
	if (exactPrivateBeta) env.LH_DSH_PRIVATE_BETA_DEFAULT = "1";
	if (protectedCourse) {
		env.LH_DSH_PRIVATE_BETA_COURSE_TOOLS = "1";
		env.LH_WINDOWS_PRIVATE_DSH_PROFILE = "product-v1";
	}
	if (privatePractice) {
		const root = realpathSync(join(/* turbopackIgnore: true */ PATHS.data, "dsh"));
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
		if (value !== undefined && (!privatePractice || name !== "DSH_AGENTS_HOME") &&
			(!protectedCourse || !["OPENROUTER_API_KEY", "OPENCODE_API_KEY", "DSH_AGENTS_HOME"].includes(name))) env[name] = value;
	}
	const entry = join(/* turbopackIgnore: true */ directory, "worker.ts");
	const classroom = startClassroom({
		entry, cwd, node, env,
		onWorkspaceEvent: env.LH_DSH_DESKTOP_PROVIDERS ? receiveWorkspaceEvent : undefined,
		onCatalogChanged: env.LH_DSH_DESKTOP_PROVIDERS ? () => {
			if (shared.__lhDshRuntime !== runtime || runtime.closing) return;
			delete runtime.catalog;
			emit("workspace-changed", { catalog: true });
		} : undefined,
		onNativeTurn: privatePractice ? undefined : (id, busy, result) => {
			nativeTurnChanged(classroom, id, busy, result);
			if (!busy) shared.__lhDshAssistants?.folders.settled(id);
		},
	});
	const runtime: Runtime = {
		classroom, exactPrivateBeta, sessions: new Map(), opening: new Set(),
		...(exactPrivateBeta ? { privateBetaWorker: { directory, node } } : {}),
	};
	void classroom.exited.then(() => {
		releaseDshBindings(classroom);
		if (shared.__lhDshPracticeRuntime === runtime) delete shared.__lhDshPracticeRuntime;
		if (shared.__lhDshRuntime === runtime) {
			delete shared.__lhDshRuntime;
			if (classroomDesktop()) clearWorkspaceApprovals();
			if (shared.__lhDshDesktop && process.connected) process.send?.({ channel: "lh:dsh", op: "closed" }, () => {});
		}
	});
	return runtime;
}

export async function shutdownDshRuntime() {
	await shared.__lhDshAssistants?.pause();
	await Promise.all([shared.__lhDshRuntime, shared.__lhDshPracticeRuntime].map(runtime =>
		runtime && (runtime.closing ??= runtime.classroom.close())));
}

const profileUnavailable = () => new Error("DSH profile selection unavailable");

/** Pin one listener and its worker throughout an operation. The status,
 * display and note-read paths must never bootstrap a replacement worker. */
function privateBetaLease(startup: "open-if-needed" | "live-only") {
	const directory = privateBetaDshDirectory();
	const mode = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE;
	const owner = mode === "product-v1" ? ownedPrivateBetaListener() : undefined;
	if (!directory || (mode === "product-v1" && !owner)) throw profileUnavailable();
	const node = process.env.LH_DSH_NODE;
	const runtime = startup === "live-only" ? shared.__lhDshRuntime : (shared.__lhDshRuntime ??= createRuntime(directory));
	if (!runtime) throw profileUnavailable();
	const live = () => {
		if (shared.__lhDshRuntime !== runtime || runtime.closing || runtime.classroom.peerLost.aborted ||
			!runtime.exactPrivateBeta || runtime.privateBetaWorker?.directory !== directory ||
			runtime.privateBetaWorker.node !== node || privateBetaDshDirectory() !== directory ||
			process.env.LH_DSH_NODE !== node || process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE !== mode) return false;
		if (!owner) return mode !== "product-v1";
		const current = ownedPrivateBetaListener();
		return current?.listener === owner.listener && current.port === owner.port &&
			current.directory === owner.directory && current.node === owner.node;
	};
	if (!live()) throw profileUnavailable();
	return { runtime, live, product: !!owner };
}

/** Only the explicit create flow may bootstrap a worker on this read path. */
export async function readPrivateBetaDshDefault(startup: "open-if-needed" | "live-only" = "open-if-needed") {
	try {
		const { runtime, live, product } = privateBetaLease(startup);
		if (runtime.productEditing) throw profileUnavailable();
		const selection = await runtime.classroom.privateBetaDefault();
		if (live() && !runtime.productEditing) {
			// This product reply follows both native owner admission and
			// installation of the protected host in the worker.
			if (product) runtime.productReady = true;
			return selection ?? undefined;
		}
	} catch { /* Hide SDK and profile internals. */ }
	throw profileUnavailable();
}

/** Explicit picker action. Read only the structured, locally registered
 * tuples for this owner. Never invoke catalog discovery or test a model. */
export async function editPrivateBetaDshDefault(request: { action: "list" } | { action: "select"; selection: ProductDshChoice },
	signal: AbortSignal) {
	if (signal.aborted || process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE !== "product-v1") throw profileUnavailable();
	const { runtime, live, product } = privateBetaLease("open-if-needed");
	if (!product || runtime.productEditing) throw profileUnavailable();
	runtime.productEditing = true;
	try {
		const owner = runtime.classroom;
		const scope = AbortSignal.any([signal, owner.peerLost, AbortSignal.timeout(20_000)]);
		const current = () => !scope.aborted && live() && runtime.classroom === owner;
		const local = await owner.productChoices(scope);
		const choices = parseProductDshChoices(local.filter(c => productDshModelSelection(c)));
		if (!choices || !current()) throw profileUnavailable();
		if (request.action === "list") {
			const saved = await owner.privateBetaDefault();
			if (!current()) throw profileUnavailable();
			return { choices, current: productDshModelStatus(saved ?? undefined) };
		}
		const select = createOwnedDshModelSelection({
			currentOwner: () => current() ? owner : undefined,
			permits: (_, choice) => choices.some(c => sameProductDshChoice(c, choice)),
			async saveNativeDefault(worker, choice, stillOwned) {
				if (!stillOwned()) throw profileUnavailable();
				const saved = productDshModelSelection(await worker.productSelect(choice, scope));
				if (!saved || !sameProductDshChoice(saved, choice)) throw profileUnavailable();
			},
			readNativeDefault: worker => worker.privateBetaDefault(),
		});
		return productDshModelStatus(await select(request.selection, scope));
	} finally { runtime.productEditing = false; }
}

/** The page can be rendered before the opening turn. A save, in contrast,
 * must already have a bound session on this exact live worker. */
export function privateDshBetaSaveMode(chatId?: string) {
	if (process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE !== "product-v1") return;
	try {
		const { runtime, product } = privateBetaLease("live-only");
		if (product && runtime.productReady && (!chatId || (runtime.sessions.has(chatId) && !runtime.opening.has(chatId)))) {
			return "confirm" as const;
		}
	} catch { /* A retired worker cannot supply a new grant. */ }
	return "unavailable" as const;
}

/** Do not add an App Strong fallback or the legacy custom-provider alias to
 * an existing Beta course. Only its privately saved pin is authoritative. */
export function preparePrivateBetaDshChat(record: ChatRecord) {
	const directory = privateBetaDshDirectory();
	const pin = record.settings?.model;
	if (!directory || !pin || (record.kind !== undefined && record.kind !== "teach") ||
		!supportsDshCourse(record) || pendingLegacyDshInput(record)) return;
	return activate(record, directory, undefined, false, {
		provider: pin.provider, model: pin.id, reasoningEffort: record.settings?.thinkingLevel,
	});
}

/** Concurrent picker requests share discovery. The next read sees provider changes. */
async function dshCatalog(): Promise<DshModel[]> {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir) return [];
	const runtime = shared.__lhDshRuntime ??= createRuntime(dir);
	if (runtime.closing) throw new Error("DSH is closing");
	if (runtime.catalog) return runtime.catalog;
	const pending = runtime.classroom.catalog().finally(() => {
		if (runtime.catalog === pending) delete runtime.catalog;
	});
	return runtime.catalog = pending;
}

export function lessonClarifications() {
	const runtime = shared.__lhDshRuntime;
	if (process.env.LH_DSH_DESKTOP_PROVIDERS !== "1" || process.env.LH_DESKTOP_SERVER !== "1" ||
		!runtime || runtime.closing || runtime.exactPrivateBeta) return;
	return runtime.classroom;
}

export function desktopClassroom() {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir || !classroomDesktop()) throw profileUnavailable();
	const runtime = shared.__lhDshRuntime ??= createRuntime(dir);
	if (runtime.closing || runtime.exactPrivateBeta) throw profileUnavailable();
	return runtime.classroom;
}

export async function defaultCoursePermission(): Promise<AccessLevel> {
	const { defaultPreset } = await desktopClassroom().permissions();
	if (!isAccess(defaultPreset)) throw new CourseError("请选择受支持的 DSH 权限。");
	return defaultPreset;
}

async function assistantModel(record: ChatRecord, kind: AssistantKind): Promise<AssistantModel> {
	const { flavor } = courses.read();
	const parent = resolveConversationSpec(record.settings, effectiveSettings().models.strong);
	const panel = await dshProviders({ action: "list" });
	const routes = panel.subagent;
	const override = flavor.roles?.[kind] ?? flavor.assistant;
	const model = override ?? routes?.defaultModel ?? (parent && dshSelection(parent));
	if (!model) throw new CourseError("请先选择主模型。");
	const models = await dshCatalog();
	const provider = model.provider === "deepseek" && !models.some(m => m.provider === model.provider && m.id === model.model)
		? "deepseek-official" : model.provider;
	if (override && routes?.allowedModels?.length && !routes.allowedModels.some(m => m.provider === provider && m.model === model.model))
		throw new CourseError("请从 DSH 允许的子代理模型中选择。");
	if (!models.some(m => m.provider === provider && m.id === model.model)) throw new CourseError("助教模型不可用，请检查模型设置。");
	return { ...model, provider };
}

export function assistantQueue() {
	if (!classroomDesktop()) throw profileUnavailable();
	return shared.__lhDshAssistants ??= new AssistantQueue({ courses, read: id => stores.chatStore.getChat(id),
		courseBusy: id => isTurnRunning(id) || nativeTurnRunning(id),
		runtime: desktopClassroom, noteReceipt: taskId => desktopClassroom().noteReceipt(taskId), model: assistantModel, limits: async () => {
			const { subagent } = await desktopClassroom().permissions();
			if (!subagent) throw new CourseError("无法读取 DSH 子代理设置。");
			return subagent;
		} });
}

async function courseWorkspace(record: ChatRecord, input?: TurnInput) {
	if (!classroomDesktop()) return;
	let index = courses.read();
	if (!index.courses[record.id]) {
		// Old courses remain unassigned until explicitly bound. No implicit cwd.
		const permission = await defaultCoursePermission();
		courses.edit(state => { state.courses[record.id] ??= { mode: "learn", permission, notes: false }; });
		index = courses.read();
	}
	const prefs = index.courses[record.id]!;
	const cwd = prefs.spaceId ? checkedRoot(spaceForCourse(index, record.id).root) : undefined;
	const reuse = !input || input.type === "steers" || input.type === "retry" || input.type === "continue" ||
		input.type === "retry-question" || input.type === "retry-answer";
	const route = courses.prepareRoute(record.id, prefs, reuse ? undefined : input.type === "text" ? input.text : "",
		record.messages.length > 0 && prefs.lastLane !== "create");
	return { workspace: { cwd, mode: route.mode, permission: prefs.permission }, commit() {
		route.commit();
		if (!reuse) changed();
	} };
}

/** Borrow the original lesson without simulating an answer. A discussion
 * must match the displayed call (including local aliases for repeated IDs).
 * Unlike a Creator request, it never consumes the next smart-mode override. */
export async function runWhilePaused(id: string, text: string, discussion?: { messageId: string; toolCallId: string }) {
	const record = stores.chatStore.getChat(id);
	const prefs = courses.read().courses[id];
	const owner = (r: ChatRecord) => r.kind === "practice" ? activeProblemOccurrenceOf(r.messages) : pendingQuestionOf(r.messages);
	const question = record && owner(record);
	if (!classroomDesktop() || !record || !question || !text.trim() || compactionInFlight(id)) throw new CourseError("请在原题待答时重试。", 409);
	if (discussion) {
		if (!supportsDshCourse(record) || !dshOwned(record) || question.messageId !== discussion.messageId ||
			question.toolCallId !== discussion.toolCallId) throw new CourseError("原题已改变，请刷新。", 409);
	} else {
		if (!prefs?.spaceId) throw new CourseError("请在有待答题的工作区课程中使用。", 409);
		if (chooseLane(prefs, text, true) !== "create") throw new CourseError("当前分工是教学，可交给后台助教或切换到创造模式。");
	}
	const error = await prepareDshChat(record, discussion ? undefined : { type: "text", text });
	if (error) throw new CourseError(discussion ? "暂时无法提问，请检查模型或等待老师完成回复。" : "未能切换到创造模式，请检查模型或等待主讲完成。", error.status);
	const classroom = desktopClassroom();
	const current = stores.chatStore.getChat(id);
	if (!current || current.createdAt !== record.createdAt || owner(current)?.messageId !== question.messageId || compactionInFlight(id) ||
		!isDeepStrictEqual(record.messages, current.messages) || nativeTurnRunning(id)) throw new CourseError("原题已改变，请刷新。", 409);
	const claim = claimPreparingTurn(id);
	if (!claim) throw new CourseError("主代理正在处理上一轮。", 409);
	let turn;
	try { turn = startCreator(id, question.messageId, text, discussion?.toolCallId); }
	catch (e) { claim.finish(); throw e; }
	const abort = () => { void classroom.cancel(id).catch(() => undefined); };
	claim.signal.addEventListener("abort", abort, { once: true });
	const live = new DshLiveReply();
	const reports = assistantQueue().pendingReports(id);
	const guidance = discussion
		? "学生暂时保留原题，正在直接向你提问。这条消息不作为答案。结合本课上下文回应，优先解释疑点或给提示，除非明确要求，不要透露答案。不要判分、另出题或推进学习进度。"
		: "当前教学题暂停，按本次创造需求执行，不作答、判题、出新题或推进学习进度。";
	void classroom.interlude(id, { text, suspendedOwnerId: question.messageId, inputId: turn.id,
		...(discussion && { purpose: "question" as const }), graphContext: guidance + "\n" + (reports?.text ?? ""),
	}, event => {
		if (event.type === "retry" || event.type === "activity") return;
		const parts = live.apply(event);
		if (parts) updateCreator(id, turn, parts);
	}).then(result => {
		endCreator(id, turn, result);
		if (turn.status === "completed") reports?.acknowledge();
	}, () => endCreator(id, turn))
		.catch(() => { /* The next native receipt can repair the journal. */ })
		.finally(() => { claim.signal.removeEventListener("abort", abort); claim.finish(); });
	return turn.id;
}

export async function dshProviders(edit: DshProviderEdit) {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir || process.env.LH_DSH_DESKTOP_PROVIDERS !== "1" || process.env.LH_DESKTOP_SERVER !== "1" ||
		process.env.LH_WINDOWS_PRIVATE_DSH_BETA || process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE) throw profileUnavailable();
	const runtime = shared.__lhDshRuntime ??= createRuntime(dir);
	if (runtime.closing || runtime.exactPrivateBeta) throw profileUnavailable();
	const rows = await runtime.classroom.providers(edit);
	if (edit.action !== "list" && edit.action !== "discover") delete runtime.catalog;
	return rows;
}

export async function syncDshPrimary(slot: import("../core/settings.ts").ModelSlot, initialize = false) {
	if (!classroomDesktop() || !slot.model) return;
	const { id, provider } = slot.model;
	const models = await dshCatalog();
	const found = models.find(m => m.provider === provider && m.id === id) ?? (provider === "deepseek"
		? models.find(m => m.provider === "deepseek-official" && m.id === id) : undefined);
	if (!found) return;
	const effort = slot.thinkingLevel && found.efforts.includes(slot.thinkingLevel) ? slot.thinkingLevel : undefined;
	await dshProviders({ action:"primary-model", initialize, choice:{ provider:found.provider, model:id, effort } });
}

export async function dshPickerModels(): Promise<ModelCatalogEntry[]> {
	const directory = await dshCatalog();
	return directory.map(({ provider, id, name, input, efforts, contextWindow }) => {
		const supportedLevels = THINKING_LEVELS.filter(level => efforts.includes(level));
		return {
			id, name, provider, input, reasoning: efforts.length > 0,
			supportedLevels: supportedLevels.length ? supportedLevels : ["off"],
			contextWindow, maxTokens: null, cost: null, dshQuote: dshQuote(provider, id, name), deepSeekOffPeak: deepSeekOffPeak(provider, id),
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

/** The persisted app transcript and the native turn must both agree. Don't
 * create a worker or recover a turn on an artifact read. */
async function dshMarkdownOutput(chatId: string, outputId?: string, view?: "managed-dsh") {
	const product = view === "managed-dsh" && process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
	const authority = () => {
		const record = stores.chatStore.getChat(chatId);
		if (!record || record.kind === "practice" || !dshOwned(record) || isTurnRunning(chatId) ||
			(product && privateDshBetaSaveMode(chatId) !== "confirm") ||
			nativeTurnRunning(chatId) || pendingLegacyDshInput(record) ||
			(view === "managed-dsh" && !privateDshBetaOwnsCourse(record))) return;
		const latest = record.messages.findLastIndex(message => message.role === "user" && message.dshInput);
		if (latest < 0) return;
		const reply = record.messages.slice(latest + 1).findLast(message => message.role === "assistant" && message.api === "dsh");
		if (!reply) return;
		const input = record.messages[latest]!;
		if (product && (input.role !== "user" || !input.dshSaveFor)) return;
		const inputId = input.id;
		if (view === "managed-dsh" && (record.messages.findLast(message => message.role === "user")?.id !== inputId ||
			record.messages.findLast(message => message.role === "assistant")?.id !== reply.id)) return;
		return { createdAt: record.createdAt, inputId, replyId: reply.id };
	};
	const before = authority();
	const runtime = shared.__lhDshRuntime;
	if (!before || !runtime) return;
	const peer = runtime.sessions.get(chatId);
	const livePeer = () => shared.__lhDshRuntime === runtime && !runtime.closing &&
		(view === undefined || (!runtime.classroom.peerLost.aborted && peer !== undefined &&
			runtime.sessions.get(chatId) === peer && !runtime.opening.has(chatId)));
	if (!livePeer()) return;
	const { inputId, replyId } = before;
	const output = await runtime.classroom.markdownOutput({ sessionId: chatId, inputId, replyId, outputId, view });
	if (output && livePeer() && isDeepStrictEqual(authority(), before)) return { output, ...before };
}

/** Called only by the authorized, owned Beta course response. Do not start
 * a worker, recover an Agent, serve bytes, or expose an unavailable peer. */
export async function privateDshBetaMarkdownOutput(chatId: string) {
	if (!privateDshBetaRequested()) return;
	try {
		const match = await dshMarkdownOutput(chatId, undefined, "managed-dsh");
		if (match?.output.view === "managed-dsh") {
			const { id, name, view } = match.output;
			return { replyId: match.replyId, createdAt: match.createdAt, receipt: { id, name, view } };
		}
	} catch { /* Unavailable display metadata does not make the course unreadable. */ }
}

const markdownHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const missingMarkdown = () => Response.json({ error: "Markdown output not found" }, { status: 404, headers: markdownHeaders });

/** The authorized GET names a single exact receipt. The Windows product
 * only accepts the retained original, even if a snapshot is available. */
export async function privateDshBetaMarkdownSnapshot(chatId: string, outputId: string): Promise<Response> {
	if (!privateDshBetaRequested() || !/^[a-f0-9]{64}$/u.test(outputId)) return missingMarkdown();
	let output;
	try { output = (await dshMarkdownOutput(chatId, outputId, "managed-dsh"))?.output; }
	catch { return missingMarkdown(); }
	const product = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
	if (output?.view !== (product ? "managed-dsh-native" : "managed-dsh-snapshot") ||
		output.id !== outputId || typeof output.text !== "string" ||
		!Number.isSafeInteger(output.size) || output.size < 1 || output.size > 32 * 1024 ||
		Buffer.byteLength(output.text, "utf8") !== output.size) return missingMarkdown();
	return new Response(output.text, {
		headers: { ...markdownHeaders, "Content-Type": "text/markdown; charset=utf-8",
			...(product && { "X-LearnHarness-Note": "original" }),
			"Content-Security-Policy": "sandbox; default-src 'none'" },
	});
}

export async function dshMarkdownGet(request: Request, id: string) {
	const origin = request.headers.get("origin");
	const site = request.headers.get("sec-fetch-site");
	if (process.env.LH_DESKTOP_SERVER !== "1" || !desktopAPIAuthorized(request.headers) ||
		(site !== null && site !== "same-origin") || (origin !== null && origin !== subscriptionRequestOrigin(request))) {
		return Response.json({ error: "Markdown output requires the trusted LearnHarness window." }, { status: 403, headers: markdownHeaders });
	}
	if (!/^chat_[a-z0-9]+_[a-f0-9]{8}$/.test(id)) return missingMarkdown();
	const query = new URL(request.url).searchParams;
	const [outputId] = query.getAll("output");
	if (query.size !== (outputId === undefined ? 0 : 1) || (outputId !== undefined && !/^[a-f0-9]{64}$/.test(outputId))) return missingMarkdown();

	let output;
	try { output = (await dshMarkdownOutput(id, outputId))?.output; }
	catch { return Response.json({ error: "Markdown output unavailable" }, { status: 503, headers: markdownHeaders }); }
	if (output?.view !== undefined) return missingMarkdown();
	if (!outputId) {
		return Response.json({ outputs: output ? [{ id: output.id, name: output.name, size: output.size }] : [] }, { headers: markdownHeaders });
	}
	if (output?.id !== outputId || output.text === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/.test(output.name) ||
		output.size > 32 * 1024 || Buffer.byteLength(output.text, "utf8") !== output.size) return missingMarkdown();
	return new Response(output.text, { headers: {
		...markdownHeaders, "Content-Type": "text/markdown; charset=utf-8",
		"Content-Disposition": 'attachment; filename="' + output.name + '"',
	} });
}

/** Reading a course may repair a missing reply, but must never enqueue input or block offline history. */
export function recoverDshReply(record: ChatRecord) {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (!dir || isTurnRunning(record.id)) return;
	const last = record.messages.findLast(message => !isNeutralTailMarker(message));
	if ((!last?.dshInput && !pendingDshHandoff(record)) || hasUnresolvedQuestion(record.messages) || tauriDshCourseRefusal(record)) return;
	const pending = pendingLegacyDshInput(record);
	if (pending) return recoverFirstLegacyReply(record, pending, dir);
	return prepareDshChat(record);
}

/** Migration switch for server-created courses. Historical records require a separate import. */
export function prepareDshChat(record: ChatRecord, input?: TurnInput): Promise<Response | undefined> | undefined {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	if (privatePracticeRequired(record)) {
		if (classroomDesktop() && dir && supportsDshCourse(record, true)) return activate(record, dir, undefined, true, undefined, input);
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
		return activate(current, dir, undefined, false, undefined, input);
	})();
	return activate(record, dir, undefined, false, undefined, input);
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

/** Keep a declared deepseek route intact. Older Pi pins may use this name
 * for the same model now registered by the official DSH adapter. */
async function findDshModel(catalog: DshModel[], selection: { provider: string; model: string }, match: "exact" | "desktop") {
	const matches = (provider: string) => catalog.find(m => m.provider === provider && m.id === selection.model);
	const exact = matches(selection.provider);
	if (exact || match === "exact" || selection.provider !== "deepseek") return exact;
	const official = matches("deepseek-official");
	if (official && !(await dshProviders({ action: "list" })).rows.some(p => p.id === "deepseek" && p.active)) {
		return official;
	}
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
	const spec = resolveRoleSpec(role, stores.settingsStore.readSettings());
	if (!spec) {
		const tier = ROLE_SLOT[role];
		const envelope = modelsNotConfigured([tier]);
		throw new Error(`${envelope.error} (missing: ${tier})`);
	}
	return dshRoleExecution(role, spec, "exact");
}

/** File imports have no owning chat. Desktop setup permits primary-only
 * profiles. Use that model only when the role and cheap slot have no pin;
 * a disconnected explicit choice must never redirect the file elsewhere. */
export async function dshNotesSubagentFor(role: "extractor" | "auditor"): Promise<ManagedSubagentExecution> {
	const settings = stores.settingsStore.readSettings();
	const spec = resolveRoleSpec(role, settings)
		?? resolveModelSpec(role, settings?.agent?.models?.[role], { cheap: settings?.models?.strong });
	if (!spec) throw new ModelsNotConfiguredError([ROLE_SLOT[role]]);
	return dshRoleExecution(role, spec, "desktop");
}

async function dshRoleExecution(role: ModelRole, spec: EffectiveModelSpec, match: "exact" | "desktop"): Promise<ManagedSubagentExecution> {
	if (!process.env.LH_DSH_RUNTIME_DIR) throw new Error("DSH runtime unavailable");
	const selection = dshSelection(spec);
	const selected = await findDshModel(await dshCatalog(), selection, match);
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
	if (classroomDesktop()) courses.birth(child.id, await defaultCoursePermission(), chatId);
	const failure = await activate(child, directory, chatId);
	if (failure) {
		stores.chatStore.deleteChat(child.id);
		return failure;
	}
	return child.id;
}

async function activate(
	record: ChatRecord, directory: string, forkFrom?: string, privatePractice = false, exactModel?: LessonSpec["model"],
	input?: TurnInput,
): Promise<Response | undefined> {
	const { id } = record;
	const settings = effectiveSettings();
	const spec = exactModel ? null : resolveConversationSpec(record.settings, settings.models.strong);
	const model = exactModel ?? (spec ? dshSelection(spec) : undefined);
	if (!model) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	try {
		let imageInput: "supported" | "unsupported" | undefined;
		if (!exactModel && (!privatePractice || classroomDesktop()) && process.env.LH_DSH_DESKTOP_PROVIDERS === "1") {
			const available = await dshCatalog();
			const chosen = await findDshModel(available, model, "desktop");
			imageInput = chosen?.input.includes("image") ? "supported" : "unsupported";
			if (!chosen) return Response.json({ code: "DSH_PROVIDER", error: available.length
				? "This model is not available in DSH. Choose a connected model in the model picker."
				: "Connect a provider in Settings → Providers, then choose a model and send again." }, { status: 503 });
			model.provider = chosen.provider;
			if (model.reasoningEffort && model.reasoningEffort !== "off" && !chosen.efforts.includes(model.reasoningEffort)) {
				return Response.json({ code: "DSH_PROVIDER", error: "Choose a supported thinking level for this DSH model." }, { status: 400 });
			}
		}
		if (isTurnRunning(id) || nativeTurnRunning(id)) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		const prepared = await courseWorkspace(record, input);
		const workspace = prepared?.workspace;
		// Rebind at the next clean turn so edits also reach an open lesson.
		const teaching = workspace?.mode === "learn" ? settings.agent.teaching : undefined;
		const key = JSON.stringify([model, settings.agent.tools, settings.agent.prompts, workspace, workspace && graphToolsEnabled(settings), teaching]);
		const runtime = privatePractice && !workspace ? (shared.__lhDshPracticeRuntime ??= createRuntime(directory, true))
			: (shared.__lhDshRuntime ??= createRuntime(directory));
		if (runtime.closing) return Response.json({ error: "DSH is closing" }, { status: 503 });
		if (exactModel && !runtime.exactPrivateBeta) return Response.json({ error: "DSH classroom is unavailable." }, { status: 503 });
		if (runtime.opening.has(id) || isTurnRunning(id) || nativeTurnRunning(id)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		const prior = runtime.sessions.get(id);
		// A failed application write can leave the worker one committed turn ahead.
		// Reopen that exact wake even if no settings changed; never resend it.
		if (prior?.key === key && !dshLegacyGateHeld(id) && !pendingDshHandoff(record)) { prepared?.commit(); return; }
		runtime.opening.add(id);
		try {
			if (prior) {
				await prior.release();
				runtime.sessions.delete(id);
			}
			const release = await bindDshChat(runtime.classroom, id, model, forkFrom, undefined, privatePractice,
				workspace ? { workspace, tasks: assistantQueue(), imageInput } : undefined);
			try { prepared?.commit(); }
			catch (error) { await release(); throw error; }
			runtime.sessions.set(id, { key, release });
		} finally {
			runtime.opening.delete(id);
		}
	} catch (error) {
		if (process.env.LH_DSH_DEBUG === "1") {
			console.error("[lh-dsh] session open failed", error instanceof Error ? error.stack ?? error.message : error);
		}
		if (error instanceof CourseError) return Response.json({ code: "DSH_WORKSPACE", error: error.message }, { status: error.status });
		if (!classroomDesktop()) return Response.json({ error: "Could not open the DSH session. Check the runtime and model settings." }, { status: 503 });
		return Response.json({ code: "DSH_SESSION", error: "暂时无法打开 DSH 会话。请在设置的「模型」中刷新提供商，检查当前模型和工作区是否可用。" }, { status: 503 });
	}
}
