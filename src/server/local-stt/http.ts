import path from "node:path";
import { DICTATION_MODELS_DIR } from "../../../config.ts";
import type { LocalSttStatus } from "../../core/local-stt.ts";
import { createLocalSttModel, PARAKEET_V3, SENSEVOICE, WHISPER_TURBO, type LocalSttModel } from "./model.ts";
import { isLocalDictationEngine, type LocalDictationEngine } from "../../core/dictation.ts";
import { apiRequestRefusal } from "../desktop-access.ts";
import { createLocalTranscriber, type LocalTranscriber } from "./runtime.ts";

export interface LocalSttDeps {
	model: Omit<LocalSttModel, "location" | "verify">;
	transcriber: LocalTranscriber;
	removal?: Promise<void>;
}

// The gate and child must be shared across route bundles and dev reloads.
export function localSttDeps(engine: LocalDictationEngine = "parakeet"): LocalSttDeps & { model: LocalSttModel } {
	const spec = engine === "sensevoice" ? SENSEVOICE : engine === "whisper-turbo" ? WHISPER_TURBO : PARAKEET_V3;
	const GLOBAL_KEY = Symbol.for("learnharness.localStt." + spec.id);
	const store = globalThis as unknown as Record<symbol, (LocalSttDeps & { model: LocalSttModel }) | undefined>;
	return (store[GLOBAL_KEY] ??= {
		model: createLocalSttModel({ spec, dir: path.join(/* turbopackIgnore: true */ DICTATION_MODELS_DIR, spec.id) }),
		transcriber: createLocalTranscriber(),
	});
}

const headers = { "Cache-Control": "no-store" };

/** One authenticated endpoint per selected model, with no automatic download. */
export async function manageLocalStt(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return Response.json({ error: refusal }, { status: 403, headers });
	const engine = new URL(request.url).searchParams.get("engine") ?? "parakeet";
	if (!isLocalDictationEngine(engine)) return Response.json({ error: "未找到语音模型" }, { status: 404, headers });
	const deps = localSttDeps(engine);
	const { model } = deps;
	if (request.method === "DELETE") return localSttRemoveResponse(deps);
	if (request.method === "PATCH") {
		const ok = await model.verify().catch(() => false);
		return Response.json({ ok }, { headers });
	}
	if (request.method === "POST") {
		if (deps.removal) return Response.json({ error: "正在移除模型" }, { status: 409, headers });
		let folder: string | undefined;
		if (request.body) {
			const body = await request.json().catch(() => undefined);
			if (process.env.LH_DSH_DESKTOP_PROVIDERS !== "1" || process.env.LH_DESKTOP_SERVER !== "1" ||
				!request.headers.get("content-type")?.startsWith("application/json") ||
				typeof body?.folder !== "string" || !/^[a-z]:[\\/]/i.test(body.folder) || body.folder.length > 1024) {
				return Response.json({ error: "请选择本机的模型目录" }, { status: 400, headers });
			}
			folder = body.folder;
		}
		void model.download(folder).catch(() => {});
	}
	return Response.json({ model: { ...model.status(), id: model.spec.id, label: model.spec.label }, location: model.location }, { headers });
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
