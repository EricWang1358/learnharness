import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { INSTALL_ANCHOR, runProfile } from "@deepseek-ai/dsh/profile-boot";
import { initEfforts, syncEfforts } from "./model-efforts.ts";
import { initProfile, loadLayeredEnv, loadOptionalPatches, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile } from "@deepseek-ai/dsh-app-boot";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { AgentHandle, AgentSetup, ModelSelection } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-llm-retry";
import type { PromptContentPart } from "@deepseek-ai/dsh-attachment";
import { BlockAssembler, createAssistantMessage, createUserMessage, type ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset, SessionSeq, type SessionId, type TurnEndReason } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-store";
import type {} from "@deepseek-ai/dsh-session-query";
import { PERSONA_PREFIX_SECTION } from "@deepseek-ai/dsh-system-prompt";
import type {} from "@deepseek-ai/dsh-web-app";
import type { Answer, DshMarkdownLookup, LegacyLessonReservation, LessonOpenMode, LessonPart, LessonPrompt, LessonResult, PracticeImageInput, StreamUpdate, TextRequest, TextResult } from "../../src/core/contracts/dsh-classroom.ts";
import { childNotice, modelFailure, pendingMarker, QuestionLog, LessonExplanation, teachingTool, type TeachingTool } from "./teaching.ts";
import { streamPluginInference } from "./plugin-inference.ts";
import { runManagedAgent, type ManagedRun } from "./managed-agent.ts";
import { captureMarkdownWorkspace, managedMarkdownOutput, markdownOutput } from "./markdown-artifact.ts";
import { protectedCourseTools, type PrivateCourseTools } from "./private-course-tools.ts";
import { prepareWorkspace, type WorkspaceBridge } from "./workspace.ts";
import type { DshActivity, DshModelFailure, DshWorkspace, InterludePrompt } from "../../src/core/contracts/dsh-classroom.ts";
import type { NativeLessonFiles, OwnedJsonlWriterLane, OwnedJsonlWriterProvider, OwnedJsonlWriterTurn } from "./lesson-writer.ts";

type Stream = (event: StreamUpdate) => void;
export class ClassroomModelError extends Error {
	readonly failure: DshModelFailure;
	constructor(failure: DshModelFailure) {
		super("DSH request failed: " + failure.code);
		this.failure = failure;
	}
}

type NativeTurn = (sessionId: string, busy: boolean, result?: LessonResult) => void;
type InterludeState = { paused: boolean; allowCreation: boolean };
interface LessonInput {
	parts: readonly LessonPart[];
	retryAnswerId?: string;
	suspendedOwnerId?: string;
	saveMarkdown?: LessonPrompt["saveMarkdown"];
	inputId?: string;
	sideUpdates?: LessonPrompt["sideUpdates"];
	answers?: readonly Answer[];
}

interface LegacyFirstStep {
	owner: LegacyLessonReservation;
	messageId?: string;
	turn?: number;
	entered: boolean;
	finished: boolean;
}

function sameLegacyOwner(a: LegacyLessonReservation, b: LegacyLessonReservation) {
	return a.sessionId === b.sessionId && a.inputId === b.inputId && a.sourceHash === b.sourceHash && a.token === b.token;
}

interface Lesson {
	workspace?: DshWorkspace;
	practice?: true;
	tools?: readonly TeachingTool[];
	sessionId: string;
	instructions: string;
	studyPreferences?: string;
	model: ModelSelection;
}

function practiceImageInputOf(modalities: readonly string[] | undefined): PracticeImageInput {
	if (modalities === undefined) return "unknown";
	return modalities.includes("image") ? "supported" : "unsupported";
}

const PRIVATE_PROFILE_NAME = "learnharness-practice";
const BASE_BUNDLE = "@deepseek-ai/dsh-base";
const PI_PROVIDER = "@deepseek-ai/dsh-llm-pi-ai/provider";
const PRACTICE_TOOLS = new Set(["problem", "conclude"]);
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const CONFIG_KEYS = new Set([
	"provider", "apiKeyEnv", "displayName", "api", "baseURL", "models", "modelOverrides", "compat",
	"defaultContextWindow", "defaultMaxTokens", "defaultInput", "reasoning", "thinkingBudgets",
	"cacheRetention", "transport", "timeoutMs", "websocketConnectTimeoutMs", "streamIdleTimeoutMs",
	"maxRequestImageBytes", "maxRequestImages", "imageOffloadCountQuantum", "requestImageBudgetCount",
	"requestImagePixelBudget", "requestImageMaxDimension", "requestImageMaxBytes", "retryPolicy",
]);
const DISABLED_IN_PRACTICE = [
	"hmr", "plugin-manager", "tool-plugin-manager", "config-editor", "settings", "session-title-llm",
	"session-log-deepseek", "session-telemetry-otel", "llm-deepseek", "llm-deepseek-account",
	"tool-bash", "tool-pwsh", "tool-jobs", "tool-fs", "tool-fs-search", "tool-web", "tool-skill",
	"agent-instructions", "skill-filesystem", "upstream-skills", "tool-agent-team", "tool-subagent",
	"tool-subagent-fork", "tool-subagent-control",
	"tool-workflow", "tool-todo", "tool-goal", "tool-registry-ptc",
] as const;

function ordinaryObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function literalProviderConfig(value: unknown, direct: boolean) {
	let nodes = 0;
	function literal(data: unknown, depth = 0): boolean {
		if (++nodes > 8192 || depth > 12) return false;
		if (data === null || typeof data === "boolean" || typeof data === "string" || Number.isFinite(data)) return true;
		if (Array.isArray(data)) return data.every(item => literal(item, depth + 1));
		if (!ordinaryObject(data)) return false;
		return Object.entries(data).every(([key, entry]) =>
			!/^(?:__|constructor$|prototype$|headers$|apiKey$|token$|secret$|authorization$)/i.test(key) && literal(entry, depth + 1));
	}
	if (!ordinaryObject(value) || !literal(value) || Object.keys(value).some(key => !CONFIG_KEYS.has(key)) ||
		(direct ? typeof value.provider !== "string" || !ROUTE.test(value.provider) : value.provider !== undefined) ||
		(value.apiKeyEnv !== undefined && (typeof value.apiKeyEnv !== "string" || !ROUTE.test(value.apiKeyEnv)))) {
		throw new Error("Private practice requires literal provider configuration and credential references");
	}
	if (value.baseURL !== undefined) {
		const url = typeof value.baseURL === "string" ? URL.parse(value.baseURL) : null;
		if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
			throw new Error("Unsupported private practice model endpoint");
		}
	}
	return value;
}

async function present(path: string) {
	try { return await lstat(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

async function verifiedSharedFile(path: string, byteLimit?: number): Promise<boolean> {
	const stat = await present(path);
	if (!stat) return false;
	if (!stat.isFile() || stat.nlink !== 1 || (byteLimit !== undefined && stat.size > byteLimit) ||
		await realpath(path) !== path) throw new Error("Unsupported shared DSH settings location");
	return true;
}

async function verifiedWebProfilePatch(home: string) {
	const profiles = join(home, "profiles");
	const web = join(profiles, "web");
	for (const dir of [profiles, web]) {
		const stat = await present(dir);
		if (!stat) return undefined;
		if (!stat.isDirectory() || await realpath(dir) !== dir) throw new Error("Unsupported shared DSH profile location");
	}
	return join(web, PROFILE_PATCH_FILENAME);
}

/** Import only data from the ordinary Models service's installed adapter,
 * never configuration expressions, local module resolution, or credentials. */
async function readPracticeProviders(home: string): Promise<Profile["patches"]> {
	const canonical: Profile["patches"] = [];
	const direct = new Map<string, { routeId: string; config: Record<string, unknown>; disabled: boolean }>();
	// This order matches DSH's official profile loader.
	for (const path of [await verifiedWebProfilePatch(home), join(home, PROFILE_PATCH_FILENAME)]) {
		if (!path || !await verifiedSharedFile(path, 256 * 1024)) continue;
		for (const patch of loadOptionalPatches(PRIVATE_PROFILE_NAME, path) ?? []) {
			if (patch.id === "llm-pi-ai") {
				if (patch.name !== undefined || (patch.disabled !== undefined && typeof patch.disabled !== "boolean") ||
					(patch.config !== undefined && (!ordinaryObject(patch.config) ||
					Object.keys(patch.config).some(key => key !== "providers") || !ordinaryObject(patch.config.providers)))) {
					throw new Error("Unsupported DSH provider settings");
				}
				canonical.push({
					id: "llm-pi-ai", ...(typeof patch.disabled === "boolean" ? { disabled: patch.disabled } : {}),
					...(patch.config ? { config: { providers: Object.fromEntries(Object.entries(patch.config.providers).map(([route, value]) => {
						if (!ROUTE.test(route)) throw new Error("Unsupported DSH provider route");
						return [route, literalProviderConfig(value, false)];
					})) } } : {}),
				});
			}
			for (const row of patch.insert ?? []) {
				if (row.name !== PI_PROVIDER) continue;
				if (typeof row.id !== "string" || !ROUTE.test(row.id) || direct.has(row.id) ||
					(row.disabled !== undefined && typeof row.disabled !== "boolean")) throw new Error("Unsupported DSH provider row");
				direct.set(row.id, { routeId: `lh-practice-provider-${direct.size}`, config: literalProviderConfig(row.config, true), disabled: row.disabled === true });
			}
			if (patch.id && direct.has(patch.id)) {
				const row = direct.get(patch.id)!;
				if ((patch.name !== undefined && patch.name !== PI_PROVIDER) ||
					(patch.disabled !== undefined && typeof patch.disabled !== "boolean")) throw new Error("Unsupported DSH provider override");
				if (patch.config !== undefined) row.config = literalProviderConfig(patch.config, true);
				if (patch.disabled !== undefined) row.disabled = patch.disabled;
			}
		}
	}
	return [...canonical, { insert: [...direct.values()].map(({ routeId, config, disabled }) => ({
		id: routeId, name: PI_PROVIDER, config, disabled,
	})) }];
}

async function bootPractice() {
	const home = process.env.DSH_HOME;
	const providerHome = process.env.LH_DSH_PROVIDER_HOME;
	if (!home || !providerHome || !isAbsolute(home) || !isAbsolute(providerHome) ||
		await realpath(home) !== join(dirname(providerHome), "practice-home") ||
		await realpath(providerHome) !== join(dirname(providerHome), "home")) throw new Error("Invalid private practice roots");
	for (const name of [PROFILE_PATCH_FILENAME, ".env", "node_modules"]) {
		if (await present(join(home, name))) throw new Error("Private practice cannot load local overlays");
	}
	for (const name of ["sessions", "storages", "attachments", join("attachments", "v1")]) {
		const path = join(home, name);
		await mkdir(path, { recursive: true, mode: 0o700 });
		if (!(await lstat(path)).isDirectory() || await realpath(path) !== join(dirname(providerHome), "practice-home", name)) {
			throw new Error("Unexpected private practice storage");
		}
	}
	// The boot project is generated per process. It contains no installed
	// user packages or credential values, and no Web or CLI bundle.
	const dir = await mkdtemp(join(home, "boot-"));
	const disposeProfile = () => rm(dir, { recursive: true, force: true });
	try {
		initProfile(dir, [BASE_BUNDLE]);
		const profile = loadProfileDirectory(PRIVATE_PROFILE_NAME, dir, INSTALL_ANCHOR, { userLayer: false });
		if (profile.layers.length !== 1 || profile.layers[0]?.packageName !== BASE_BUNDLE || profile.skippedBundles.length) {
			throw new Error("Could not load the pinned DSH base profile");
		}
		const credentialFile = join(providerHome, ".credentials.yaml");
		// Validate the optional path, not the credential contents. Only the
		// installed DSH credentials service opens it.
		await verifiedSharedFile(credentialFile);
		profile.patches = [
			...DISABLED_IN_PRACTICE.map(id => ({ id, disabled: true })),
			{ id: "credentials", config: { path: credentialFile } },
			...await readPracticeProviders(providerHome),
		];
		const host = await runProfile({
			environment: loadLayeredEnv(PRIVATE_PROFILE_NAME, dir),
			profile: PRIVATE_PROFILE_NAME, resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
			args: [], patchFiles: [],
		});
		if (host.ctx.get("webServer")) {
			await host.shutdown.shutdown(1);
			throw new Error("A private practice profile must be IPC-only");
		}
		return { ...host, disposeProfile };
	} catch (error) {
		await disposeProfile();
		throw error;
	}
}

// In-process only. No worker flag, RPC parameter or user-supplied profile
// may select the provider. The product mounts it after native admission.
type SaveObserver = (turn: OwnedJsonlWriterTurn) => void;
type OwnedProvider = Readonly<{ provider: OwnedJsonlWriterProvider; onSave?: SaveObserver; native?: NativeLessonFiles; installedWriter?: true }>;
type OwnedLane = Readonly<{ lane: OwnedJsonlWriterLane; onSave?: SaveObserver }>;

/** Run once in the Node process that owns DSH_HOME and its shutdown hooks. */
export async function startHost(onNativeTurn?: NativeTurn, privatePractice = false, exactPrivateBeta = false,
	protectedCourse = false, owned?: OwnedProvider, bridge?: WorkspaceBridge) {
	if (bridge && (privatePractice || exactPrivateBeta || protectedCourse || owned)) throw new Error("Invalid classroom workspace host");
	if ((protectedCourse && (privatePractice || !exactPrivateBeta)) ||
		(owned && (!protectedCourse || !Object.isFrozen(owned) || !Object.isFrozen(owned.provider) ||
			(owned.installedWriter ? !owned.native : typeof owned.onSave !== "function") || (owned.native && (!Object.isFrozen(owned.native) ||
				!owned.provider.ownsProfile(owned.native.profile)))))) throw new Error("Invalid private classroom tools mode");
	const workspace = privatePractice ? undefined : await captureMarkdownWorkspace(process.cwd());
	// The ordinary worker's cwd is set before boot by the app. In particular
	// Windows can match a durable occurrence without asserting a file ACL.
	const nativeMarkdownCwd = privatePractice ? undefined : workspace?.path ?? await realpath(process.cwd()).catch(() => undefined);
	if (owned?.native && nativeMarkdownCwd !== join(owned.native.profile.dshRoot, "workspace")) {
		await owned.native.stop();
		throw new Error("Private classroom workspace is unavailable");
	}
	const privateHost = privatePractice ? await bootPractice() : undefined;
	const { ctx, shutdown } = privateHost ?? await runProfile({
		environment: loadLayeredEnv("dsh"),
		profile: "web",
		args: ["--host", "127.0.0.1", "--port", "0", "--no-open"],
		patchFiles: [join(import.meta.dirname, "host.patch.yml"),
			...(!exactPrivateBeta && !bridge && process.env.LH_DSH_NATIVE_WORKSPACE === "1"
				? [join(import.meta.dirname, "native-workspace.patch.yml")] : []),
			...(protectedCourse ? [join(import.meta.dirname, "private-course-tools.patch.yml")] : []),
			...(owned?.installedWriter ? [join(import.meta.dirname, "windows-product.patch.yml")] : [])],
	});
	if (bridge) {
		await initEfforts(ctx);
		bridge.observeCatalog(ctx);
	}
	if (protectedCourse && !nativeMarkdownCwd) {
		await shutdown.shutdown(1);
		throw new Error("Private classroom workspace is unavailable");
	}
	const coursePolicy = protectedCourse && nativeMarkdownCwd ? protectedCourseTools(ctx, nativeMarkdownCwd, owned?.native) : undefined;
	const courseScopes = new Map<SessionId, PrivateCourseTools>();
	const lessons = new Map<SessionId, Promise<ActiveLesson>>();
	type PreparedLegacy = {
		data: Awaited<ReturnType<typeof ctx.sessionData.create>>;
		selection: ModelSelection;
		agentOptions: Awaited<ReturnType<typeof ctx.llm.resolveCallConfig>>;
		preset: string;
	};
	const reservations = new Map<SessionId, { owner: LegacyLessonReservation; model: ModelSelection; pending: Promise<PreparedLegacy> }>();
	let closing: Promise<void> | undefined;

	async function resolveSelection(model: ModelSelection) {
		syncEfforts(ctx);
		// LearnHarness stores "off" even for a model without reasoning controls.
		// Such DSH routes require the field to be absent. Other selections must validate exactly.
		if (model.reasoningEffort === "off") {
			const info = await ctx.llm.resolveModelInfo(model.provider, model.model);
			if (!info.reasoning?.efforts.some(e => e.id === "off")) return { provider: model.provider, model: model.model };
		}
		return model;
	}

	async function generate(input: Omit<TextRequest, "model">, model: ModelSelection, signal: AbortSignal, delta: (text: string) => void): Promise<TextResult> {
		if (closing) throw new Error("DSH host is closing");
		const selection = await ctx.llm.resolveCallConfig(await resolveSelection(model), signal);
		const messages = input.turns.map(({ role, text }) => {
			const content = [{ type: "text" as const, text }];
			if (role === "user") return { role, content };
			return createAssistantMessage({ content, source: { provider: model.provider, model: model.model } });
		});
		const assembler = new BlockAssembler();
		for await (const chunk of ctx.llm.stream({
			...selection, messages, system: input.instructions, signal, sessionId: brandString<SessionId>(input.sessionId),
		})) {
			assembler.push(chunk);
			if (chunk.type === "text-delta") delta(chunk.text);
		}
		const { finish, usage } = assembler;
		const outcome = signal.aborted || finish.kind === "aborted" ? "aborted"
			: finish.kind === "stop" || finish.kind === "max-tokens" ? "done" : "error";
		const blocks = outcome === "done" ? assembler.blocks() : assembler.interruptedBlocks();
		const text = blocks.map(block => block.type === "text" ? block.text : "").join("");
		return { text, outcome, usage };
	}

	async function reserveLegacy(owner: LegacyLessonReservation, model: ModelSelection) {
		if (coursePolicy) throw new Error("Private classroom history is read-only");
		const id = brandString<SessionId>(owner.sessionId);
		if (closing || reservations.has(id) || lessons.has(id) || ctx.agents.get(id)) throw new Error("Lesson is already active");
		const pending = (async () => {
			const selection = await resolveSelection(model);
			const agentOptions = await ctx.llm.resolveCallConfig(selection);
			const preset = (await ctx.agentPresets.resolve()).id;
			const cwd = await realpath(process.cwd());
			if (closing) throw new Error("DSH host is closing");
			// No seed, flush or Agent publication. This is a disposable
			// writer lease, not a native conversation or an input receipt.
			const data = await ctx.sessionData.create(id, { cwd, agentPreset: preset });
			return { data, selection, agentOptions, preset };
		})();
		const entry = { owner, model, pending };
		reservations.set(id, entry);
		try {
			await pending;
			if (reservations.get(id) !== entry || closing) throw new Error("Legacy reservation is no longer current");
		} catch (error) {
			if (reservations.get(id) === entry) {
				reservations.delete(id);
				await pending.then(prepared => prepared.data.close(), () => undefined);
			}
			throw error;
		}
	}

	async function discardLegacy(owner: LegacyLessonReservation) {
		const id = brandString<SessionId>(owner.sessionId);
		const entry = reservations.get(id);
		if (!entry) return;
		if (!sameLegacyOwner(entry.owner, owner)) throw new Error("Wrong legacy reservation owner");
		reservations.delete(id);
		await entry.pending.then(prepared => prepared.data.close(), () => undefined);
	}

	async function commitLegacy(owner: LegacyLessonReservation, lesson: Lesson) {
		const id = brandString<SessionId>(owner.sessionId);
		const entry = reservations.get(id);
		if (closing || !entry || !sameLegacyOwner(entry.owner, owner) || lesson.sessionId !== id ||
			entry.model.provider !== lesson.model.provider || entry.model.model !== lesson.model.model ||
			entry.model.reasoningEffort !== lesson.model.reasoningEffort || lessons.has(id) || ctx.agents.get(id)) {
			throw new Error("Legacy reservation cannot be published");
		}
		reservations.delete(id);
		const pending = (async () => {
			const prepared = await entry.pending;
			if (closing) {
				await prepared.data.close();
				throw new Error("DSH host is closing");
			}
			return activate(lesson, id, false, {
				prepared, first: { owner, entered: false, finished: false },
			});
		})();
		lessons.set(id, pending);
		try {
			return await pending;
		} catch (error) {
			if (lessons.get(id) === pending) lessons.delete(id);
			throw error;
		}
	}

	async function activate(
		lesson: Lesson, sessionId: SessionId, mode: LessonOpenMode,
		legacy?: { prepared: PreparedLegacy; first: LegacyFirstStep },
	) {
		if (coursePolicy && (legacy || typeof mode !== "boolean")) throw new Error("Private classroom history is read-only");
		if (owned && !owned.provider.permits(ctx, sessionId, mode === true)) throw new Error("Private lesson is unavailable");
		const ownedScope = coursePolicy ? await coursePolicy.prepare(sessionId, mode === true) : undefined;
		try { return await activatePrepared(lesson, sessionId, mode, ownedScope, legacy); }
		catch (error) {
			await owned?.native?.stop();
			throw error;
		}
	}

	async function activatePrepared(
		lesson: Lesson, sessionId: SessionId, mode: LessonOpenMode, ownedScope?: PrivateCourseTools,
		legacy?: { prepared: PreparedLegacy; first: LegacyFirstStep },
	) {
		if (ownedScope && !owned && mode === true && (await ctx.sessionPersistence.stat(sessionId))?.header.cwd !== ownedScope.path) {
			throw new Error("Private classroom workspace is unavailable");
		}
		// Pin the cut before model resolution or disk access can race a parent reply.
		const parent = typeof mode === "object"
			? await lessons.get(brandString<SessionId>(mode.forkFrom)) : undefined;
		const cut = parent?.forkPoint();
		if (typeof mode === "object" && !cut) throw new Error("No active lesson to fork");
		// Beta stores the selected native tuple verbatim. The older app-only
		// interpretation of "off" must not silently modify that selection.
		const selection = legacy?.prepared.selection ?? (exactPrivateBeta ? lesson.model : await resolveSelection(lesson.model));
		const options = legacy?.prepared.agentOptions ?? await ctx.llm.resolveCallConfig(selection);
		// Classroom jobs run independently so their results never wake the
		// speaker. They still consume one level of DSH's delegation budget.
		const background = lesson.workspace?.role === "assistant";
		if (background && !ctx.get("subagents")?.resolveMaxDepth()) throw new Error("DSH delegation is disabled");
		const agentOptions = background ? { ...options, subagentDepth: 1 } : options;
		const practiceImageInput = privatePractice
			? practiceImageInputOf((await ctx.llm.resolveModelInfo(selection.provider, selection.model)).inputModalities)
			: undefined;
		if (lesson.workspace !== undefined && !bridge) throw new Error("This runtime does not support classroom workspaces");
		const workspace = bridge ? prepareWorkspace(ctx, lesson.workspace ?? {
			mode: "learn", permission: ctx.permissionPresets.defaultPreset,
		}, bridge) : undefined;
		const preset = privatePractice ? undefined : workspace ? workspace.preset
			: legacy?.prepared.preset ?? (mode === false ? (await ctx.agentPresets.resolve()).id : cut?.preset);
		const interludes = workspace && lesson.workspace && !background
			? { paused: false, allowCreation: lesson.workspace.mode === "create" } : undefined;
		const setup: AgentSetup = async (scope, agent) => {
			if (privatePractice) scope.tools.restrict({ allow: [] });
			else await ctx.agentPresets.mount(scope, workspace?.preset ?? ctx.agentPresets.presetForSession(agent.session) ?? preset);
			const names = (lesson.tools ?? []).map(tool => tool.name);
			ownedScope?.configure(scope, names);
			if (workspace) await workspace.bind(scope, agent, names);
			scope.systemPrompt.section({
				name: PERSONA_PREFIX_SECTION,
				order: scope.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
				text: workspace ? workspace.instructions + "\n\n" + lesson.instructions : lesson.instructions,
				interpolate: false,
			});
			// DSH sends only changed sections. Keep edits out of the long teaching
			// prefix. An empty section withdraws previously active preferences,
			// even on a resumed session; it sends nothing on a default session.
			if ((lesson.workspace || lesson.studyPreferences !== undefined) && !background) scope.systemPrompt.section({
				name: "DSH Learn study preferences",
				order: scope.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX") + 1,
				text: lesson.studyPreferences ?? "",
				interpolate: false,
			});
			const explanation = lesson.workspace && !background && names.includes("plan_init") ? new LessonExplanation() : undefined;
			if (explanation) scope.on("session/event", (session, event) => {
				if (session !== agent.session) return;
				if (event.type === "turn/start") explanation.start();
				if (event.type === "assistant/message") {
					for (const block of event.data.message.content) if (block.type === "text") explanation.observe(block.text);
				}
			});
			for (const tool of lesson.tools ?? []) {
				if (scope.tools.get(tool.name, privatePractice || ownedScope || workspace ? agent : undefined)) throw new Error(`Tool already registered: ${tool.name}`);
				const entry = teachingTool(tool, explanation);
				if (!interludes || ["delegate_to_assistant", "rename_course", "query_knowledge_graph", "query_assistant_tasks"].includes(tool.name)) {
					scope.tools.register(entry);
				} else {
					// Hide the classroom definitions at both declaration and dispatch.
					// Neither an explanation nor a separate task may replace the pending batch.
					scope.tools.include({
						get: name => !interludes.paused && name === entry.name ? entry : undefined,
						getAll: () => interludes.paused ? [] : [entry],
					});
				}
			}
			if (privatePractice) {
				const tools = scope.tools.getAll(agent);
				if (tools.length !== PRACTICE_TOOLS.size || tools.some(tool => !PRACTICE_TOOLS.has(tool.name))) {
					throw new Error("Unexpected tool in private DSH practice");
				}
			}
			if (ownedScope && coursePolicy) {
				ownedScope.bind(scope, agent, names);
				coursePolicy.bind(agent, ownedScope);
				scope.effect(() => () => {
					ownedScope.end();
					coursePolicy.release(agent, ownedScope);
				});
			}
			agent.model.select(selection);
			if (legacy) {
				const first = legacy.first;
				scope.on("agent/pre-step", ({ messages, turn }, next) => {
					if (first.finished) return next();
					if (first.entered) {
						// Tool continuations of the app's first turn may
						// finish, but new native user/steering input is not
						// admitted while the app owns the first receipt.
						if (turn === first.turn && !messages.some(message => message.source.kind === "user")) return next();
						return Promise.resolve({ kind: "reject" as const });
					}
					// Match the actual private prompt's minted ID, never
					// a native rpcId or user-controlled request body.
					if (!first.messageId || messages.length !== 1 || messages[0]?.id !== first.messageId) {
						return Promise.resolve({ kind: "reject" as const });
					}
					first.turn = turn;
					return next();
				});
				scope.on("session/event", (session, event) => {
					if (session === agent.session && event.type === "user/message" && event.data.id === first.messageId) first.entered = true;
				});
			}
			// DSH forks inherit queued prompts. They belong to the original course only.
			if (cut && (agent.inbox.nextTurn.length || agent.inbox.nextStep.length)) agent.inbox.clear();
		};
		let observed: OwnedLane | undefined;
		async function acquire() {
			if (owned) {
				if (!ownedScope?.canProduceNotes || legacy || cut || typeof mode !== "boolean") throw new Error("Private lesson is unavailable");
				const lane = mode ? await owned.provider.resumeTeacher(ctx, { sessionId, agentOptions, setup })
					: await owned.provider.createFresh(ctx, { sessionId, agentOptions, agentPreset: preset, setup });
				observed = { lane, onSave: owned.onSave };
				return lane.handle;
			}
			if (legacy) return ctx.agents.createFromData(legacy.prepared.data, { mode: "create", agentOptions, setup });
			if (cut) {
				using source = await ctx.sessionQuery.observeSession(cut.id);
				const data = await source.data.fork(sessionId, { at: cut.at, meta: { agentPreset: preset, ...(workspace?.cwd && { cwd: workspace.cwd }) } });
				return ctx.agents.createFromData(data, { mode: "create", agentOptions, setup });
			}
			if (mode === true) return ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
			if (privatePractice) {
				const existing = await ctx.sessionPersistence.stat(sessionId);
				if (existing) {
					// Open can persist DSH's initial selection/permission metadata
					// before the app's first save. Reuse only that empty shell.
					if (existing.formatStatus !== "current" || existing.header.isSeeded ||
						(existing.sizeBytes ?? Infinity) > 16 * 1024) throw new Error("Unexpected practice history");
					const { events } = await ctx.sessionQuery.readSession(sessionId);
					const setupOnly = new Set(["model/selection", "permission/preset", "sandbox/mode", "approval/policy"]);
					if (events.some(event => !setupOnly.has(event.type))) throw new Error("Practice history does not match");
					return ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
				}
			}
			return ctx.agents.create({
				sessionId, agentOptions, setup,
				meta: { cwd: ownedScope?.path ?? workspace?.cwd ?? await realpath(process.cwd()), agentPreset: preset },
			});
		}
		const handle = await acquire();
		try {
			await ctx.sessions.flush(handle.agent.session);
			const log = new QuestionLog(handle.agent.ctx.get("attachments"));
			await log.sync(handle.agent.session);
			if (ownedScope) courseScopes.set(sessionId, ownedScope);
			return new ActiveLesson(handle, log, () => {
				lessons.delete(sessionId);
				courseScopes.delete(sessionId);
			}, onNativeTurn, legacy?.first, practiceImageInput, ownedScope, observed, interludes);
		} catch (error) {
			await handle.dispose();
			throw error;
		}
	}

	async function openLesson(lesson: Lesson, mode: LessonOpenMode = false) {
		if (!!lesson.practice !== privatePractice || (privatePractice && (typeof mode !== "boolean" ||
			lesson.tools?.length !== PRACTICE_TOOLS.size || new Set(lesson.tools.map(tool => tool.name)).size !== PRACTICE_TOOLS.size ||
			lesson.tools.some(tool => !PRACTICE_TOOLS.has(tool.name))))) throw new Error("Invalid private practice session");
		const sessionId = brandString<SessionId>(lesson.sessionId);
		if (closing) throw new Error("DSH host is closing");
		if (reservations.has(sessionId) || lessons.has(sessionId) || ctx.agents.get(sessionId)) throw new Error("Lesson is already active");
		const pending = activate(lesson, sessionId, mode);
		lessons.set(sessionId, pending);
		try {
			return await pending;
		} catch (error) {
			lessons.delete(sessionId);
			throw error;
		}
	}

	async function recoverLegacy(id: string, inputId: string, sourceHash: string): Promise<LessonResult> {
		const sessionId = brandString<SessionId>(id);
		if (closing || reservations.has(sessionId)) throw new Error("Legacy lesson is still preparing");
		const live = ctx.sessions.get(sessionId);
		if (live) await ctx.sessions.flush(live);
		// Observe the existing log without creating or resuming an Agent.
		// A missing record, an uncommitted turn or any other receipt is
		// never authority to enqueue the app's saved request.
		const { events } = await ctx.sessionQuery.readSession(sessionId);
		const first = events.find(event => event.type === "step/start");
		const inputs = events.filter(event => event.type === "user/message" && event.data.source.kind === "user"
			&& !("rpcId" in event.data.source) && "learnharnessInputId" in event.data.source && event.data.source.learnharnessInputId === inputId);
		const input = inputs[0];
		if (!first || first.type !== "step/start" || inputs.length !== 1 || !input || input.type !== "user/message" ||
			!("learnharnessLegacySource" in input.data.source) || input.data.source.learnharnessLegacySource !== sourceHash) {
			throw new Error("No completed first legacy receipt for this source");
		}
		const end = events.find(event => event.type === "turn/end" && event.data.turn === first.data.turn);
		if (!end || end.type !== "turn/end" || end.data.reason.kind !== "completed" ||
			input.seq <= first.seq || input.seq >= end.seq) {
			throw new Error("No completed first legacy receipt");
		}
		const log = new QuestionLog(ctx.get("attachments"));
		await log.sync({ readEvents: (from, to) => Promise.resolve(events.slice(from, to)) }, SessionLogOffset(end.seq + 1));
		const result = log.result("", true);
		if (!result.receipt || !("inputId" in result.receipt) || result.receipt.inputId !== inputId ||
			!result.steps.length || result.nativeInputs?.length || result.skippedOwnerId) throw new Error("Legacy receipt does not match");
		return result;
	}

	/** Old note jobs each owned a single ta-<task> session. Read only the
	 * matching completed input. Do not open an agent or replay a prompt. */
	async function readNoteReceipt(taskId: string) {
		if (!bridge || closing || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(taskId)) return;
		const id = brandString<SessionId>("ta-" + taskId);
		if (lessons.has(id) || ctx.agents.get(id)) return;
		const persisted = await ctx.sessionPersistence.stat(id);
		if (persisted?.formatStatus !== "current" || (persisted.sizeBytes ?? Infinity) > 4 * 1024 * 1024) return;
		const { events } = await ctx.sessionQuery.readSession(id);
		const starts = events.filter(e => e.type === "turn/start");
		const end = events.find(e => e.type === "turn/end");
		if (starts.length !== 1 || end?.type !== "turn/end" || end.data.reason.kind !== "completed") return;
		const inputs = events.filter(e => e.type === "user/message" && e.data.source.kind === "user");
		const input = inputs[0];
		if (inputs.length !== 1 || input?.type !== "user/message" || input.seq >= end.seq ||
			!("learnharnessInputId" in input.data.source) || input.data.source.learnharnessInputId !== taskId) return;
		const replies = events.filter(e => e.type === "assistant/message").filter(e =>
			e.data.turn === end.data.turn && e.seq > input.seq && e.seq < end.seq);
		if (!replies.length) return;
		const text = replies.flatMap(e => e.data.message.content.flatMap(b => b.type === "text" ? [b.text] : [])).join("\n");
		return { text: text.slice(-64000), usage: replies.map(e => e.data.usage ?? null) };
	}

	async function readMarkdownOutput(lookup: DshMarkdownLookup) {
		// The native route never loads a journal by pathname or falls back to
		// saved text. It only asks the current in-process owner to read.
		if (owned) {
			if (!owned.native || closing || lookup.view !== "managed-dsh") return;
			const id = brandString<SessionId>(lookup.sessionId), pending = lessons.get(id);
			if (!pending || !courseScopes.get(id)?.native) return;
			const active = await pending;
			if (closing || lessons.get(id) !== pending) return;
			const output = await active.readNativeOutput(lookup);
			return !closing && lessons.get(id) === pending ? output : undefined;
		}
		const managed = lookup.view === "managed-dsh";
		if (closing || (managed ? !nativeMarkdownCwd || !ctx.get("webServer") : !workspace) ||
			(managed && lookup.outputId !== undefined && !exactPrivateBeta)) return;
		const id = brandString<SessionId>(lookup.sessionId);
		const owner = managed ? ctx.agents.get(id) : undefined;
		const ownedScope = courseScopes.get(id);
		if (managed && coursePolicy && !ownedScope?.canProduceNotes) return;
		const receiptCwd = ownedScope?.path ?? nativeMarkdownCwd;
		const idle = () => {
			const agent = ctx.agents.get(id);
			return agent ? agent.status === "idle" && (!managed || agent === owner) &&
				(!coursePolicy || courseScopes.get(id) === ownedScope) : !managed;
		};
		if (!idle()) return;
		// Keep GET's replay small. It never opens/resumes an Agent or writes a log.
		const persisted = await ctx.sessionPersistence.stat(id);
		if (persisted?.formatStatus !== "current" || (persisted.sizeBytes ?? Infinity) > 2 * 1024 * 1024 || !idle()) return;
		const log = await ctx.sessionQuery.readSession(id);
		const result = managed
			? (receiptCwd === undefined ? undefined : managedMarkdownOutput(log, lookup, receiptCwd))
			: workspace && await markdownOutput(log, lookup, workspace);
		return idle() && !closing ? result : undefined;
	}

	async function drain() {
		// Wait for all writer leases, including unpublished ones and lessons still opening.
		const reserved = [...reservations.values()].map(entry => discardLegacy(entry.owner));
		const native = owned?.native?.stop().then(stopped => {
			if (!stopped) throw new Error("Private classroom files did not stop");
		});
		const results = await Promise.allSettled([native, ...reserved, ...[...lessons.values()].map(async pending => (await pending).close())]);
		const failures = results.filter(result => result.status === "rejected");
		await privateHost?.disposeProfile();
		await shutdown.shutdown(failures.length ? 1 : 0);
		if (failures.length) throw new AggregateError(failures.map(result => result.reason), "DSH shutdown failed");
	}
	return {
		ctx, openLesson, generate, reserveLegacy, discardLegacy, commitLegacy, recoverLegacy, readMarkdownOutput, readNoteReceipt,
		async managedAgent(input: Parameters<typeof runManagedAgent>[1], model: ModelSelection, run: ManagedRun) {
			return runManagedAgent(ctx, input, await resolveSelection(model), run);
		},
		async *pluginStream(input: Parameters<typeof streamPluginInference>[2], model: ModelSelection) {
			const attachments = ctx.get("attachments");
			if (!attachments) throw new Error("This DSH profile has no attachment store");
			const selection = await resolveSelection(model);
			yield* streamPluginInference(options => ctx.llm.stream(options), attachments, { ...input, reasoningEffort: selection.reasoningEffort });
		},
		close: () => closing ??= drain(),
	};
}

async function promptContent(handle: AgentHandle, parts: readonly LessonPart[]): Promise<ContentBlock[]> {
	const attachments = handle.agent.ctx.get("attachments");
	if (!attachments) throw new Error("This DSH profile has no attachment store");
	return attachments.admitPromptContent(parts.map((part): PromptContentPart => {
		if (part.type === "text") return { type: "text", text: part.text };
		const { data, mimeType } = part;
		if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp" && mimeType !== "image/gif") {
			throw new Error("Unsupported image format");
		}
		return { type: "image", data, mediaType: mimeType };
	}));
}

class ActiveLesson {
	private readonly handle: AgentHandle;
	private readonly released: () => void;
	private closing?: Promise<void>;
	private pending?: Promise<string>;
	private beforeInput?: SessionSeq;
	private nativeWrites = Promise.resolve();
	private nativeCut?: SessionSeq;
	private classroomTurn?: number;
	private settled?: LessonResult;
	private cancelled = false;
	private readonly log: QuestionLog;
	private readonly legacy?: LegacyFirstStep;
	private readonly practiceImageInput?: PracticeImageInput;
	private readonly ownedScope?: PrivateCourseTools;
	private readonly observed?: OwnedLane;
	private readonly interludes?: InterludeState;
	private saveRequest?: AbortController;

	constructor(handle: AgentHandle, log: QuestionLog, released: () => void, onNativeTurn?: NativeTurn, legacy?: LegacyFirstStep,
		practiceImageInput?: PracticeImageInput, ownedScope?: PrivateCourseTools, observed?: OwnedLane, interludes?: InterludeState) {
		this.handle = handle;
		this.log = log;
		this.released = released;
		this.legacy = legacy;
		this.practiceImageInput = practiceImageInput;
		this.ownedScope = ownedScope;
		this.observed = observed;
		this.interludes = interludes;
		const { agent } = handle;
		// A native delegation can finish after a question or interlude. Park
		// that notice in DSH's durable next-step queue instead of asking the
		// model to start a new turn while the learner is still answering.
		let waiting = interludes && log.batch.questions.length > 0;
		if (interludes) agent.ctx.on("agent/pre-step", async ({ step, messages }, next) => {
			if (!waiting || (step > 1 && interludes.paused) || !messages.length ||
				!messages.every(m => childNotice(m.source.kind))) return next();
			for (const m of messages) {
				const source = { ...m.source, learnharnessParked: true };
				agent.inject({ ...m, source });
			}
			return { kind: "enter", messages: [] };
		}, { prepend: true });
		// A native composer bypasses submit(). Capture its cut before the inbox
		// insertion so a branch never replays the still-unclaimed user message.
		agent.ctx.on("session/event", (session, event) => {
			if (session !== agent.session || this.closing || (this.legacy && !this.legacy.finished)) return;
			if (interludes && event.type === "tool/result" && !event.data.message.isError && event.data.meta === pendingMarker) waiting = true;
			if (event.type === "user/message" && event.data.source.kind === "learnharness-answer") waiting = false;
			if (event.type === "agent/inbox/spliced" && event.data.inserted.some(m => m.source.kind === "user")
				&& !this.pending && this.nativeCut === undefined && event.seq > 0) {
				this.nativeCut = SessionSeq(event.seq - 1);
				onNativeTurn?.(session.id, true);
			}
			const claimed = event.type === "user/message" && event.data.source.kind === "user" && "rpcId" in event.data.source;
			if (event.type !== "turn/end" && !claimed) return;
			if (event.type === "turn/end") {
				const queued = agent.inbox.nextTurn.length > 0;
				const native = event.data.turn !== this.classroomTurn && this.nativeCut !== undefined;
				this.nativeCut = queued ? event.seq : undefined;
				if (!native) {
					if (queued) onNativeTurn?.(session.id, true);
					return;
				}
			} else if (this.nativeCut === undefined) {
				return; // Steering within the active classroom turn settles with its receipt.
			}
			const pending = this.pending;
			this.nativeWrites = this.nativeWrites.then(async () => {
				await pending?.catch(() => undefined);
				await agent.ctx.sessions.flush(session);
				await log.sync(session, SessionLogOffset(event.seq + 1));
				const result = log.result("");
				if (!claimed || result.skippedOwnerId) onNativeTurn?.(session.id, claimed || this.nativeCut !== undefined, result);
			}).catch(() => onNativeTurn?.(session.id, this.nativeCut !== undefined));
		});
	}

	get questions() {
		return this.log.batch.questions;
	}

	async readNativeOutput(lookup: DshMarkdownLookup) {
		const stable = () => !this.pending && !this.closing && this.handle.agent.status === "idle";
		if (!stable()) return;
		const note = await this.ownedScope?.native?.output(lookup);
		return stable() ? note : undefined;
	}

	finishLegacy(owner: LegacyLessonReservation) {
		const first = this.legacy;
		const receipt = this.settled?.receipt;
		if (!first || !sameLegacyOwner(first.owner, owner) || !receipt || !("inputId" in receipt) ||
			receipt.inputId !== owner.inputId || !first.entered) throw new Error("Legacy completion receipt does not match");
		first.finished = true;
	}

	forkPoint() {
		const { session } = this.handle.agent;
		const at = this.beforeInput ?? this.nativeCut;
		if (this.closing || at === undefined) throw new Error("Lesson is not generating");
		return { id: session.id, at, preset: session.header.agentPreset };
	}

	result(text: string, recovering = false) {
		const result = !recovering && this.settled ? this.settled : this.log.result(text, recovering);
		const failed = recovering && !this.ownedScope && this.log.failedAnswer;
		if (failed) {
			result.failedAnswer = { receipt: failed.receipt, ...failed.route, failure: failed.failure };
		}
		return recovering && this.practiceImageInput !== undefined ? { ...result, practiceImageInput: this.practiceImageInput } : result;
	}

	cancel() {
		if (!this.pending) return;
		this.cancelled = true;
		this.saveRequest?.abort();
		this.ownedScope?.end();
		if (this.handle.agent.status === "running") this.handle.agent.cancel({ kind: "user" });
	}

	interlude(input: InterludePrompt, stream?: Stream) {
		if (!this.interludes || this.legacy ||
			(input.purpose === "question" ? !this.log.batch.questions.length : input.purpose !== undefined || !this.interludes.allowCreation) ||
			typeof input.suspendedOwnerId !== "string" || !input.suspendedOwnerId ||
			typeof input.inputId !== "string" || !input.inputId || input.inputId.length > 256 ||
			typeof input.text !== "string" || (!input.text.trim() && !input.images?.length) || input.saveMarkdown !== undefined) {
			throw new Error("Invalid classroom interlude");
		}
		return this.prompt(input, stream, undefined, input.suspendedOwnerId);
	}

	prompt(input: string | LessonPrompt, stream?: Stream, answers?: readonly Answer[], suspendedOwnerId?: string) {
		const { text, graphContext, images, inputId, sideUpdates, saveMarkdown, retryAnswerId } = typeof input === "string" ? { text: input } : input;
		if (retryAnswerId !== undefined) {
			if (!retryAnswerId || this.ownedScope || this.practiceImageInput !== undefined || answers || suspendedOwnerId ||
				text || graphContext || images || sideUpdates || inputId || saveMarkdown) throw new Error("Invalid DSH answer receipt");
			// Wake the existing session like the manual Continue fallback. The
			// full answer and all its images are already in DSH's durable history.
			return this.submit({ retryAnswerId, parts: [{ type: "text", text: "Continue" }] }, stream);
		}
		if (saveMarkdown !== undefined && (answers !== undefined || images !== undefined || graphContext !== undefined ||
			sideUpdates !== undefined || typeof text !== "string" || !text.trim())) {
			throw new Error("Invalid classroom note request");
		}
		const parts = answers?.flatMap(answer => answer.content) ?? [];
		if (graphContext) parts.push({ type: "text", text: graphContext });
		for (const update of sideUpdates ?? []) parts.push({ type: "text", text: update.content });
		if (text) parts.push({ type: "text", text });
		if (images) parts.push(...images);
		return this.submit({ parts, inputId, answers, sideUpdates, saveMarkdown, suspendedOwnerId }, stream);
	}

	answer(answers: readonly Answer[], stream?: Stream, followup?: LessonPrompt) {
		return this.prompt(followup ?? "", stream, structuredClone(answers));
	}

	private async submit(input: LessonInput, stream?: Stream) {
		const first = this.legacy && !this.legacy.finished;
		if (this.closing || this.pending || (!first && this.handle.agent.status !== "idle")) throw new Error("Lesson is unavailable");
		this.cancelled = false;
		this.settled = undefined;
		this.beforeInput = SessionSeq(this.handle.agent.session.seq - 1);
		if (this.interludes) this.interludes.paused = input.suspendedOwnerId !== undefined;
		this.pending = this.run(input, stream);
		try {
			return await this.pending;
		} finally {
			this.pending = undefined;
			this.classroomTurn = undefined;
			this.beforeInput = undefined;
			if (this.interludes) this.interludes.paused = false;
		}
	}

	private async run({ parts, inputId, answers, sideUpdates, saveMarkdown, suspendedOwnerId, retryAnswerId }: LessonInput, stream?: Stream) {
		const { agent } = this.handle;
		const first = this.legacy && !this.legacy.finished ? this.legacy : undefined;
		if (first && (first.owner.inputId !== inputId || first.messageId || answers || sideUpdates?.length)) {
			throw new Error("Only the identified first legacy prompt may run");
		}
		await this.nativeWrites;
		if (first && agent.status !== "idle") await agent.whenIdle();
		const before = agent.session.seq;
		await this.log.sync(agent.session);
		this.log.check(answers, suspendedOwnerId);
		if (retryAnswerId && this.log.failedAnswer?.receipt.answerIds.at(-1) !== retryAnswerId) {
			throw new Error("DSH answer receipt changed");
		}
		// A confirmation belongs to the last settled reply of this exact
		// course. Neither natural-language requests nor a prior answer confer
		// file access, and the grant itself is not sent to the model.
		if (saveMarkdown !== undefined) {
			const last = this.log.result("").steps.at(-1)?.response;
			if (!this.ownedScope?.canProduceNotes || this.legacy || !last ||
				!saveMarkdown || Object.getPrototypeOf(saveMarkdown) !== Object.prototype ||
				Object.keys(saveMarkdown).length !== 2 || !Object.hasOwn(saveMarkdown, "courseId") ||
				!Object.hasOwn(saveMarkdown, "replyId") || saveMarkdown.courseId !== agent.session.id ||
				saveMarkdown.replyId !== last.id || typeof inputId !== "string" || !inputId || inputId.length > 256 ||
				inputId === last.id || before !== agent.session.seq) throw new Error("Invalid classroom note request");
		}
		if (this.cancelled) throw new Error("Lesson cancelled");
		// The generic DSH projector may substitute omission text for images on
		// a text-only route. Private practice never queues that as a new answer.
		if (this.practiceImageInput !== undefined && parts.some(part => part.type === "image")) {
			const model = agent.model.current();
			if (!model || practiceImageInputOf((await agent.ctx.llm.resolveModelInfo(model.provider, model.model)).inputModalities) !== "supported") {
				throw new Error("The selected DSH practice model cannot accept images");
			}
		}
		if (this.cancelled) throw new Error("Lesson cancelled");
		const content = await promptContent(this.handle, parts);
		if (this.cancelled) throw new Error("Lesson cancelled");
		if (this.closing || agent.status !== "idle") throw new Error("Lesson is unavailable");
		// The DSH log requires JSON values, including every optional source field.
		const source = retryAnswerId ? { kind: "learnharness-retry" as const, answerId: retryAnswerId } : answers ? {
			kind: "learnharness-answer" as const,
			questions: answers.map(a => a.seq), answerIds: answers.map(a => a.id),
			...(inputId ? { inputId } : {}),
		} : {
			kind: "user" as const,
			...(inputId ? { learnharnessInputId: inputId } : {}),
			...(suspendedOwnerId ? { learnharnessSuspendedOwnerId: suspendedOwnerId } : {}),
			...(first ? { learnharnessLegacySource: first.owner.sourceHash } : {}),
		};
		const message = createUserMessage({
			source: sideUpdates?.length ? { ...source, learnharnessSideUpdates: sideUpdates } : source,
			content,
		});
		if (first) first.messageId = message.id;
		let turn: number | undefined;
		let end: TurnEndReason | undefined;
		let through: SessionLogOffset | undefined;
		const queued = Promise.withResolvers<void>();
		const replies: string[] = [];
		const unclaim = agent.ctx.on("agent/inbox/claimed", input => {
			if (input.message.id === message.id && (!this.ownedScope || input.agent === agent)) {
				this.classroomTurn = turn = input.turn;
				this.ownedScope?.claim(message.id, input.turn);
			}
		});
		let attempt: string | undefined;
		let activity: DshActivity | undefined;
		const unstream = agent.ctx.on("agent/assistant-stream", payload => {
			if (!stream || payload.agent !== agent || turn === undefined) return;
			const { frame } = payload;
			if (frame.type === "start" && frame.turn === turn) {
				activity = undefined;
				attempt = frame.attemptId;
				stream({ type: "start", attempt });
			} else if (frame.attemptId === attempt && frame.type === "chunk") {
				// Forward user-visible model blocks only. Tool arguments, adapter
				// metadata and credentials never cross this stream.
				const chunk = frame.chunk;
				if ((chunk.type === "block-start" && chunk.blockType === "tool-call") || chunk.type === "tool-call-delta" ||
					(chunk.type === "block-end" && chunk.block.type === "tool-call")) {
					// A tool can take hundreds of chunks. Send only changes, even
					// when the adapter repeats its name on every fragment.
					const name = chunk.type === "tool-call-delta" ? chunk.name
						: chunk.type === "block-end" && chunk.block.type === "tool-call" ? chunk.block.name : undefined;
					const next = name && ["probe", "quiz", "recall", "explain", "problem", "ask_user_question"].includes(name)
						? "question" : activity ?? "working";
					if (activity !== next) stream({ type: "activity", attempt, activity: next });
					activity = next;
				} else if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
					if (chunk.text) activity = undefined;
					stream({ type: chunk.type === "text-delta" ? "text" : "reasoning", attempt, index: chunk.index, text: chunk.text });
				} else if (chunk.type === "block-end" && (chunk.block.type === "text" || chunk.block.type === "reasoning")) {
					// Some adapters only provide an assembled block, others also
					// send deltas. Reconcile by index instead of appending twice.
					stream({ type: "block", attempt, index: chunk.index, kind: chunk.block.type, text: chunk.block.text });
				}
			} else if (frame.attemptId === attempt && frame.type === "end") {
				const committed = frame.outcome.kind === "committed" && frame.outcome.eventType === "assistant/message";
				stream({ type: "end", attempt, committed });
				attempt = undefined;
			}
		});
		const unsubscribe = agent.ctx.on("session/event", (session, event) => {
			if (session !== agent.session || turn === undefined) return;
			// The native loop owns the delay and the next attempt. Surface its
			// wait without forwarding errors, provider names or retry metadata.
			if (stream && this.ownedScope && (event.type === "llm/retry" || event.type === "llm/retry-started") && event.data.turn === turn) {
				stream({ type: "retry", waiting: event.type === "llm/retry" });
			}
			if (event.type === "turn/end" && event.data.turn === turn) {
				this.ownedScope?.end(turn);
				end = event.data.reason;
				through = SessionLogOffset(event.seq + 1);
				if (agent.inbox.nextTurn.length) queued.resolve();
			}
			if (event.type === "assistant/message" && event.data.turn === turn) {
				for (const block of event.data.message.content) {
					if (block.type === "text") replies.push(block.text);
				}
			}
		});
		try {
			if (saveMarkdown !== undefined && before !== agent.session.seq) throw new Error("The lesson changed before saving");
			let canPublish: (() => boolean) | undefined;
			if (this.observed) {
				this.saveRequest?.abort();
				if (saveMarkdown !== undefined) {
					const request = this.saveRequest = new AbortController();
					const turn = this.observed.lane.beginTurn(Object.freeze(message), request.signal);
					if (!turn || (this.ownedScope?.native && (!inputId || !this.ownedScope.native.begin(inputId, turn)))) {
						throw new Error("Private note writer is unavailable");
					}
					canPublish = () => turn.canPublish();
					this.observed.onSave?.(turn);
					if (turn.lifetime.aborted || this.cancelled || this.closing || agent.session.seq !== before) {
						throw new Error("The lesson changed before saving");
					}
				}
			}
			this.ownedScope?.begin(message.id, saveMarkdown !== undefined, canPublish);
			if (answers || suspendedOwnerId) {
				for (const report of this.log.childReports()) {
					if (!agent.inbox.nextStep.some(m => m.id === report.id)) agent.inject(report);
				}
			}
			agent.followup(message);
			await Promise.race([agent.whenIdle(), queued.promise]);
			await agent.ctx.sessions.flush(agent.session);
			await this.log.sync(agent.session, through);
			if (end?.kind === "error") throw new ClassroomModelError(this.log.failedAnswer?.failure ?? modelFailure(end.error));
			if (end?.kind !== "completed") throw new Error(`Lesson ended: ${end?.kind ?? "unknown"}`);
			this.log.assertCommitted(turn);
			const text = replies.join("");
			const result = this.log.result(text);
			if (saveMarkdown !== undefined && this.ownedScope?.native) {
				const replyId = result.steps.at(-1)?.response.id;
				if (!inputId || !replyId || !await this.ownedScope.native.settle({
					sessionId: agent.session.id, inputId, replyId, view: "managed-dsh",
				})) throw new Error("The private note could not be verified");
			}
			this.settled = result;
			return text;
		} finally {
			if (!this.settled) this.saveRequest?.abort();
			this.ownedScope?.end();
			unstream();
			unsubscribe();
			unclaim();
		}
	}

	close() {
		return this.closing ??= this.release();
	}

	private async release() {
		const { agent } = this.handle;
		this.saveRequest?.abort();
		this.ownedScope?.end();
		const nativeQuiescence = this.ownedScope?.native?.stop();
		let transferred = false;
		const handoff = this.observed && !this.cancelled && !this.pending && this.settled?.receipt &&
			!this.settled.batch.questions.length && this.settled.steps.at(-1)?.tools.some(tool =>
				tool.name === "probe_done" && tool.details && typeof tool.details === "object" &&
				"ok" in tool.details && tool.details.ok === true);
		try {
			if (agent.status !== "idle") agent.cancel({ kind: "disposed" });
			await agent.whenIdle();
			await this.pending?.catch(() => undefined);
			await this.nativeWrites;
			if (nativeQuiescence && await nativeQuiescence !== true) throw new Error("Private course files did not stop");
			await agent.ctx.sessions.flush(agent.session);
			if (handoff && this.observed) {
				await this.observed.lane.releaseForTeacher();
				transferred = true;
			}
		} finally {
			try { if (!transferred) await this.handle.dispose(); }
			finally { this.released(); }
		}
	}
}
