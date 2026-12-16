import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PATHS } from "../../config.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { DshModel, LessonSpec } from "../core/contracts/dsh-classroom.ts";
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
		onNativeTurn: privatePractice ? undefined : (id, busy, result) => nativeTurnChanged(classroom, id, busy, result),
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
			if (shared.__lhDshDesktop && process.connected) process.send?.({ channel: "lh:dsh", op: "closed" }, () => {});
		}
	});
	return runtime;
}

export async function shutdownDshRuntime() {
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

async function activate(
	record: ChatRecord, directory: string, forkFrom?: string, privatePractice = false, exactModel?: LessonSpec["model"],
): Promise<Response | undefined> {
	const { id } = record;
	const settings = effectiveSettings();
	const spec = exactModel ? null : resolveConversationSpec(record.settings, settings.models.strong);
	const model = exactModel ?? (spec ? dshSelection(spec) : undefined);
	if (!model) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	const key = JSON.stringify([model, settings.agent.tools, settings.agent.prompts]);
	try {
		const runtime = privatePractice ? (shared.__lhDshPracticeRuntime ??= createRuntime(directory, true))
			: (shared.__lhDshRuntime ??= createRuntime(directory));
		if (runtime.closing) return Response.json({ error: "DSH is closing" }, { status: 503 });
		if (exactModel && !runtime.exactPrivateBeta) return Response.json({ error: "DSH classroom is unavailable." }, { status: 503 });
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
