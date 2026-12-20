import {
	DICTATION_ENGINES, DICTATION_MAX_PCM_BYTES, DICTATION_SAMPLE_RATE, DSH_CLIP_SECONDS, batchDictationLanguageHint, dictationKey, isDictationEngineId, isDictationLanguage, isGroqDictationModel, isLocalDictationEngine, isQwenDictationEngine,
} from "../core/dictation.ts";
import { normalizeBaseUrl, type DictationServiceSettings } from "../core/settings.ts";
import { resolveSettings } from "../core/settings-resolution.ts";
import { readSettings } from "../store/settings.ts";
import { apiRequestRefusal } from "./desktop-access.ts";
import { customSttKey } from "./custom-stt-key.ts";
import { keyValue } from "./keys.ts";
import { transcribeParakeet, localSttDeps, qwenSupported } from "./local-stt/http.ts";
import { stripQwenHeader } from "./local-stt/qwen-transcript.cjs";

/** Only public engine ids cross the settings boundary. Never probe a cloud endpoint. */
export function availableDictationEngines(settings?: DictationServiceSettings) {
	return DICTATION_ENGINES.map(e => e.id).filter(id => {
		try {
			if (isLocalDictationEngine(id)) {
				if (isQwenDictationEngine(id) && !qwenSupported()) return false;
				const deps = localSttDeps(id);
				return !deps.removal && deps.model.status().state === "ready";
			}
			if (id === "custom") {
				const url = settings?.customBaseUrl;
				return !!(url && settings.customModel?.trim() && customSttKey(url)?.trim());
			}
			const key = dictationKey(id);
			return !!key && !!keyValue(key)?.trim();
		} catch { return false; }
	});
}

type Config = Required<DictationServiceSettings>;
const HEADER_LIMIT = 8192;
const RESPONSE_LIMIT = 1024 * 1024;
const OPENAI_ERROR_LIMIT = 16 * 1024;
const response = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const failure = (message: string, status = 400) => response({ message }, status);
const stale = () => failure("Dictation settings changed during recording. Record again with the current settings.", 409);

function recordingConfig(request: Request): Config | undefined {
	const header = request.headers.get("x-dictation-config");
	if (!header || header.length > HEADER_LIMIT) return;
	try {
		const raw = JSON.parse(decodeURIComponent(header)) as Record<string, unknown>;
		const { engine, language, customBaseUrl, customModel, groqModel } = raw;
		if (!isDictationEngineId(engine) || !isDictationLanguage(language) || !isGroqDictationModel(groqModel)) return;
		if (typeof customBaseUrl !== "string" || customBaseUrl.length > 2048 || normalizeBaseUrl(customBaseUrl) !== customBaseUrl) return;
		if (typeof customModel !== "string" || customModel.length > 256 || customModel.trim() !== customModel) return;
		return { engine, language, customBaseUrl, customModel, groqModel };
	} catch { return; }
}

function stillCurrent(config: Config): boolean {
	const saved = readSettings();
	const current = resolveSettings(saved).dictation;
	if (process.env.LH_DSH_DESKTOP_PROVIDERS === "1") {
		current.engine = saved?.dictation?.engine ?? "sensevoice";
		current.language = saved?.dictation?.language ?? "multi";
	}
	return config.engine === current.engine
		&& (isLocalDictationEngine(config.engine) || config.language === current.language)
		&& (config.engine !== "groq" || config.groqModel === current.groqModel)
		&& (config.engine !== "custom" || (config.customBaseUrl === current.customBaseUrl && config.customModel === current.customModel));
}

class BodyLimitError extends Error {}

/** Count stream bytes, not just the optional announced size. Cancellation
 * wakes even a pending reader; never wait on cancellation of a remote stream. */
async function readBytes(message: Request | Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
	signal.throwIfAborted();
	if (Number(message.headers.get("content-length")) > limit) {
		void message.body?.cancel().catch(() => undefined);
		throw new BodyLimitError();
	}
	if (!message.body) return new Uint8Array();
	const reader = message.body.getReader();
	const cancel = () => { void reader.cancel().catch(() => undefined); };
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new BodyLimitError();
			chunks.push(value);
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return bytes;
}

/** OpenAI documents distinct quota, spend, and rate-limit failures under
 * HTTP 429. Classify only known structured codes/types; never display the
 * upstream text or headers, which may contain account details. Missing,
 * malformed, oversized or slow error bodies retain a helpful fallback. */
async function openAITranscriptionError(upstream: Response, signal: AbortSignal): Promise<string> {
	const status = upstream.status;
	let code: unknown;
	let type: unknown;
	try {
		const errorSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
		const result = JSON.parse(new TextDecoder().decode(await readBytes(upstream, OPENAI_ERROR_LIMIT, errorSignal))) as { error?: { code?: unknown; type?: unknown } } | null;
		code = result?.error?.code;
		type = result?.error?.type;
	} catch {
		// Preserve cancellation of the dictation itself; diagnostic parsing
		// failures alone do not replace the upstream HTTP failure.
		signal.throwIfAborted();
	}
	if (code === "model_not_found") return `OpenAI transcription model is unavailable (${status}). Check that your API project has access to gpt-transcribe; the free API tier is not supported.`;
	if (status !== 429) return `OpenAI transcription failed (${status}).`;
	switch (code) {
		case "credit_balance_exhausted": return "OpenAI API credits exhausted (429). Add credits to your API billing account before recording again.";
		case "organization_spend_limit_exceeded": return "OpenAI organization API spend limit reached (429). Check your organization’s API spend limits.";
		case "project_spend_limit_exceeded": return "OpenAI project API spend limit reached (429). Check your project’s API spend limits.";
		case "api_key_spend_limit_exceeded": return "OpenAI API key spend limit reached (429). Check the key’s API spend limit.";
		case "organization_usage_limit_exceeded": return "OpenAI organization API usage limit reached (429). Check your organization’s approved API usage limit.";
	}
	const quota = "OpenAI API quota exhausted (429). Check API credits, billing and spend limits for the API project; ChatGPT subscription access alone does not guarantee API quota.";
	const rate = "OpenAI API rate limit reached (429). Wait before recording again and check your gpt-transcribe rate limits; the free API tier is not supported.";
	if (code === "insufficient_quota") return quota;
	if (code === "rate_limit_exceeded" || code === "slow_down") return rate;
	if (type === "insufficient_quota") return quota;
	if (type === "rate_limit_error" || type === "rate_limit_exceeded") return rate;
	return "OpenAI rejected transcription (429). Check API credits, billing, rate limits and project access to gpt-transcribe; the free API tier is not supported.";
}

/** The only media format admitted is the capture worklet's signed 16-bit
 * little-endian mono PCM. The WAV header is generated here, never trusted
 * from the client. No audio is written to disk. */
function wav(pcm: Uint8Array<ArrayBuffer>): Blob {
	const header = new ArrayBuffer(44);
	const view = new DataView(header);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
	};
	ascii(0, "RIFF"); view.setUint32(4, 36 + pcm.byteLength, true); ascii(8, "WAVE");
	ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
	view.setUint16(22, 1, true); view.setUint32(24, DICTATION_SAMPLE_RATE, true);
	view.setUint32(28, DICTATION_SAMPLE_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
	ascii(36, "data"); view.setUint32(40, pcm.byteLength, true);
	return new Blob([header, pcm], { type: "audio/wav" });
}

/** POST handler shared by the dynamic batch routes. Dependency injection is
 * limited to the transport and on-device inference for offline tests. */
export async function batchTranscriptionPost(request: Request, engine: string, deps = { fetchFn: fetch, local: transcribeParakeet }): Promise<Response> {
	const refusal = apiRequestRefusal(request);
	if (refusal) return failure(refusal, 403);
	if (!isDictationEngineId(engine) || engine === "deepgram") return failure("Unknown batch dictation engine.", 404);
	if (isQwenDictationEngine(engine) && !qwenSupported()) return failure("Qwen3-ASR requires DSH for Windows x64.", 409);
	if (request.headers.get("content-type") !== "application/octet-stream") return failure("Expected PCM audio.", 415);
	const config = recordingConfig(request);
	if (!config || config.engine !== engine) return failure("Invalid recording settings.");
	if (!stillCurrent(config)) return stale();
	if (engine === "custom" && (!config.customBaseUrl || !config.customModel)) return failure("Configure the custom transcription server and model in Settings first.", 503);

	let pcm: Uint8Array<ArrayBuffer>;
	try {
		pcm = await readBytes(request, process.env.LH_DSH_DESKTOP_PROVIDERS === "1" ? DSH_CLIP_SECONDS * DICTATION_SAMPLE_RATE * 2 : DICTATION_MAX_PCM_BYTES, request.signal);
	} catch (error) {
		if (request.signal.aborted) return failure("Dictation cancelled.", 499);
		return error instanceof BodyLimitError ? failure(process.env.LH_DSH_DESKTOP_PROVIDERS === "1" ? "语音输入最长 90 秒" : "Recording exceeds the ten-minute limit.", 413) : failure("Could not read dictation audio.");
	}
	const announced = request.headers.get("content-length");
	if (!pcm.byteLength || pcm.byteLength % 2 !== 0 || (announced !== null && Number(announced) !== pcm.byteLength)) return failure("Invalid PCM audio.");
	// Upload yields. Reconfirm the snapshot immediately before choosing
	// routing/credentials; never process a clip under newly saved settings.
	if (!stillCurrent(config)) return stale();
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
	try {
		signal.throwIfAborted();
		if (isLocalDictationEngine(engine)) {
			const text = await deps.local(pcm, signal, localSttDeps(engine));
			signal.throwIfAborted();
			return response({ text });
		}
		const key = engine === "custom" ? customSttKey(config.customBaseUrl) : keyValue(dictationKey(engine)!);
		const label = engine === "openai" ? "OpenAI" : engine === "groq" ? "Groq" : engine === "siliconflow" ? "硅基流动" : engine === "gemini-asr" ? "Gemini" : "Custom transcription server";
		if (engine !== "custom" && !key?.trim()) return failure(`${label} dictation needs an API key in Settings.`, 503);
		if (engine === "gemini-asr") {
			// One short WAV and one explicit destination. No Files API or paid retry.
			const data = Buffer.from(await wav(pcm).arrayBuffer()).toString("base64");
			if (!stillCurrent(config)) return stale();
			const upstream = await deps.fetchFn("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent", {
				method: "POST", redirect: "error", cache: "no-store", signal,
				headers: { "content-type": "application/json", "x-goog-api-key": key!.trim() },
				body: JSON.stringify({ contents: [{ parts: [{ inlineData: { mimeType: "audio/wav", data } }] }] }),
			});
			if (!upstream.ok) {
				void upstream.body?.cancel().catch(() => undefined);
				return failure(`Gemini 转写失败（${upstream.status}）`, 502);
			}
			const result = JSON.parse(new TextDecoder().decode(await readBytes(upstream, RESPONSE_LIMIT, signal)));
			const parts = result?.candidates?.[0]?.content?.parts;
			if (!Array.isArray(parts)) return failure("Gemini 没有返回文字", 502);
			return response({ text: parts.flatMap(p => typeof p?.text === "string" && !p.thought ? [p.text] : []).join("").trim() });
		}
		const endpoint = engine === "openai" ? "https://api.openai.com/v1/audio/transcriptions"
			: engine === "groq" ? "https://api.groq.com/openai/v1/audio/transcriptions"
				: engine === "siliconflow" ? "https://api.siliconflow.cn/v1/audio/transcriptions"
				: `${config.customBaseUrl}/audio/transcriptions`;
		const form = new FormData();
		form.append("file", wav(pcm), "dictation.wav");
		form.append("model", engine === "openai" ? "gpt-transcribe" : engine === "groq" ? config.groqModel : engine === "siliconflow" ? "FunAudioLLM/SenseVoiceSmall" : config.customModel);
		if (engine !== "siliconflow") form.append("response_format", "json");
		const languageHint = batchDictationLanguageHint(config.language);
		if (languageHint && engine !== "siliconflow") form.append("language", languageHint);
		const upstream = await deps.fetchFn(endpoint, {
			method: "POST", redirect: "error", cache: "no-store", signal,
			headers: key ? { Authorization: `Bearer ${key.trim()}` } : undefined,
			body: form,
		});
		if (!upstream.ok) {
			if (engine === "openai" && [403, 404, 429].includes(upstream.status)) {
				return failure(await openAITranscriptionError(upstream, signal), 502);
			}
			void upstream.body?.cancel().catch(() => undefined);
			return failure(`${label} transcription failed (${upstream.status}).`, 502);
		}
		const result = JSON.parse(new TextDecoder().decode(await readBytes(upstream, RESPONSE_LIMIT, signal))) as { text?: unknown } | null;
		if (!result || typeof result.text !== "string") return failure(`${label} returned an invalid transcription.`, 502);
		return response({ text: engine === "custom" ? stripQwenHeader(result.text) : result.text });
	} catch {
		if (request.signal.aborted) return failure("Dictation cancelled.", 499);
		if (signal.aborted) return failure("Transcription timed out.", 504);
		if (isQwenDictationEngine(engine)) return failure("Qwen3-ASR 本机识别失败，请检查 NVIDIA 驱动、可用显存和模型文件，或切换至 SenseVoice Small。", 503);
		return failure("Transcription could not be completed. Check your dictation provider settings and try again.", 502);
	}
}
