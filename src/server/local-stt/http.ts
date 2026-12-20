import path from "node:path";
import { DICTATION_MODELS_DIR } from "../../../config.ts";
import type { LocalSttStatus } from "../../core/local-stt.ts";
import type { DictationSettings } from "../../core/settings.ts";
import { readSettings } from "../../store/settings.ts";
import QWEN from "./qwen-manifest.cjs";
import { createLocalSttModel, PARAKEET_V3, SENSEVOICE, WHISPER_TURBO, type LocalSttModel } from "./model.ts";
import { isLocalDictationEngine, isQwenDictationEngine, type LocalDictationEngine, type QwenDictationEngine } from "../../core/dictation.ts";
import { apiRequestRefusal } from "../desktop-access.ts";
import { readOptionalJson } from "../custom-provider-body.ts";
import { createLocalTranscriber, createQwenTranscribers, type LocalTranscriber } from "./runtime.ts";
import { createSharedRuntime } from "./runtime-bundle.ts";

export interface LocalSttDeps {
	model: Omit<LocalSttModel, "location" | "verify">;
	transcriber: LocalTranscriber;
	removal?: Promise<void>;
}

type ManagedDeps = LocalSttDeps & { model: LocalSttModel; runtimeInstalled?: () => boolean };

function createQwenGroup() {
	const dir = path.join(/* turbopackIgnore: true */ DICTATION_MODELS_DIR, QWEN.id);
	const shared = createSharedRuntime(dir, QWEN.runtime, [...QWEN.files, ...QWEN.q4.files]);
	const voice = createQwenTranscribers();
	function tier(engine: QwenDictationEngine): ManagedDeps {
		const spec = engine === "qwen3-asr-q4" ? QWEN.q4 : QWEN;
		return { model: createLocalSttModel({ dir, spec, shared }), transcriber: voice(engine), runtimeInstalled: shared.available };
	}
	return { "qwen3-asr": tier("qwen3-asr"), "qwen3-asr-q4": tier("qwen3-asr-q4") };
}

// The download gate and GPU slot must be shared across route bundles and dev reloads.
export function localSttDeps(engine: LocalDictationEngine = "parakeet"): ManagedDeps {
	if (isQwenDictationEngine(engine)) {
		const groups = globalThis as unknown as Record<symbol, ReturnType<typeof createQwenGroup> | undefined>;
		return (groups[Symbol.for("learnharness.localStt.qwenGroup")] ??= createQwenGroup())[engine];
	}
	const spec = engine === "sensevoice" ? SENSEVOICE : engine === "whisper-turbo" ? WHISPER_TURBO : PARAKEET_V3;
	const GLOBAL_KEY = Symbol.for("learnharness.localStt." + spec.id);
	const store = globalThis as unknown as Record<symbol, ManagedDeps | undefined>;
	return (store[GLOBAL_KEY] ??= {
		model: createLocalSttModel({ spec, dir: path.join(/* turbopackIgnore: true */ DICTATION_MODELS_DIR, spec.id) }),
		transcriber: createLocalTranscriber(),
	});
}

const headers = { "Cache-Control": "no-store" };

export function qwenSupported() {
	return process.platform === "win32" && process.arch === "x64" &&
		process.env.LH_DSH_DESKTOP_PROVIDERS === "1" && process.env.LH_DESKTOP_SERVER === "1";
}

function prepareQwen(deps: LocalSttDeps) {
	const dir = !deps.removal && deps.model.directory();
	if (dir) void deps.transcriber.warmup?.(dir).catch(() => {});
}

/** Apply a saved transition once. Settings reads, polling and unrelated
 * writes must never restart a model that was released after ten minutes. */
export function syncQwenVoice(next: DictationSettings | undefined, previous?: DictationSettings) {
	if (!qwenSupported()) return;
	const changed = next?.engine !== previous?.engine;
	if (isQwenDictationEngine(previous?.engine) && (changed || (previous.qwenPreload && !next?.qwenPreload))) {
		void localSttDeps(previous.engine).transcriber.stop().catch(() => {});
	}
	if (isQwenDictationEngine(next?.engine) && next.qwenPreload && (changed || !previous?.qwenPreload)) {
		prepareQwen(localSttDeps(next.engine));
	}
}

export function preloadSelectedVoice() {
	if (qwenSupported()) syncQwenVoice(readSettings()?.dictation);
}

/** An explicit microphone press only prepares the already selected model.
 * This endpoint can neither download a model nor change the saved choice. */
export async function prepareLocalStt(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return Response.json({ error: refusal }, { status: 403, headers });
	const engine = new URL(request.url).searchParams.get("engine");
	if (request.method !== "POST" || !qwenSupported() || !isQwenDictationEngine(engine) ||
		(await readOptionalJson(request, 0).catch(() => null)) !== undefined || readSettings()?.dictation?.engine !== engine) {
		return Response.json({ error: "请确认当前语音模型" }, { status: 409, headers });
	}
	const deps = localSttDeps(engine);
	prepareQwen(deps);
	return localSttStatusResponse(deps);
}

/** One authenticated endpoint per selected model, with no automatic download. */
export async function manageLocalStt(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return Response.json({ error: refusal }, { status: 403, headers });
	const engine = new URL(request.url).searchParams.get("engine") ?? "parakeet";
	if (!isLocalDictationEngine(engine)) return Response.json({ error: "未找到语音模型" }, { status: 404, headers });
	const qwen = isQwenDictationEngine(engine);
	if (qwen && !qwenSupported()) return Response.json({ unsupported: true }, { status: 409, headers });
	const deps = localSttDeps(engine);
	const { model } = deps;
	if (request.method === "DELETE") return localSttRemoveResponse(deps);
	if (request.method === "PATCH") {
		const ok = await model.verify().catch(() => false);
		return Response.json({ ok }, { headers });
	}
	if (request.method === "POST") {
		const body = await readOptionalJson(request, 8192).catch(() => null);
		if (deps.removal) return Response.json({ error: "正在移除模型" }, { status: 409, headers });
		let folder: string | undefined;
		if (body !== undefined) {
			if (process.env.LH_DSH_DESKTOP_PROVIDERS !== "1" || process.env.LH_DESKTOP_SERVER !== "1" ||
				!request.headers.get("content-type")?.startsWith("application/json") ||
				!body || typeof body !== "object" || !("folder" in body) ||
				typeof body.folder !== "string" || !/^[a-z]:[\\/]/i.test(body.folder) || body.folder.length > 1024) {
				return Response.json({ error: "请选择本机的模型目录" }, { status: 400, headers });
			}
			folder = body.folder;
		}
		void model.download(folder).then(() => {
			if (!qwen) return;
			const selected = readSettings()?.dictation;
			if (selected?.engine === engine && selected.qwenPreload) prepareQwen(deps);
		}).catch(() => {});
	}
	return Response.json({ model: { ...model.status(), id: model.spec.id, label: model.spec.label }, location: model.location,
		...(qwen && { runtime: deps.transcriber.status?.(), runtimeInstalled: deps.runtimeInstalled?.(),
			weightFile: model.spec.files[0]?.name, weightBytes: model.spec.files[0]?.size }) }, { headers });
}

export function localSttStatusResponse(deps: LocalSttDeps = localSttDeps()): Response {
	const status: LocalSttStatus = { model: { ...deps.model.status(), id: deps.model.spec.id, label: deps.model.spec.label } };
	return Response.json(status, { headers });
}

/** Only the explicit model-download action starts network I/O. */
export function localSttDownloadResponse(deps: LocalSttDeps = localSttDeps()): Response {
	if (deps.removal) return Response.json({ error: "Model removal is in progress" }, { status: 409, headers });
	// Errors and progress are exposed in model status, not this response.
	deps.model.download().catch(() => {});
	return localSttStatusResponse(deps);
}

/** Fence admission before waiting for worker exit and pending download cleanup. */
export async function localSttRemoveResponse(deps: LocalSttDeps = localSttDeps()): Promise<Response> {
	deps.removal ??= (async () => {
		await deps.transcriber.stop();
		await deps.model.remove();
	})().finally(() => { deps.removal = undefined; });
	try {
		await deps.removal;
		return localSttStatusResponse(deps);
	} catch {
		return Response.json({ error: "Could not remove the on-device speech model" }, { status: 500, headers });
	}
}

export async function transcribeParakeet(pcm: Uint8Array, signal: AbortSignal, deps: LocalSttDeps = localSttDeps()): Promise<string> {
	signal.throwIfAborted();
	if (deps.removal) throw new Error("Model removal is in progress");
	const dir = deps.model.directory();
	if (!dir) throw new Error("The on-device speech model is not downloaded");
	return deps.transcriber.transcribe(dir, pcm, signal);
}
