/** Managed Parakeet model, adapted from PR #905 (and its downloader from #478). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { LocalSttModelState } from "../../core/local-stt.ts";
import { matchesBundle, readAsset, unpackRuntime, type RuntimeBundle, type SharedRuntime } from "./runtime-bundle.ts";

export interface LocalSttModelFile {
	name: string;
	size: number;
	sha256: string;
}

export interface LocalSttModelSpec {
	runtime?: RuntimeBundle;
	mirror?: string;
	id: string;
	label: string;
	repo: string;
	revision: string;
	files: readonly LocalSttModelFile[];
}

/** Hashes verified against StudyHub's pinned ModelScope exports. Short
 * dictation uses LearnHarness quiet-point segmentation, no extra VAD file. */
export const SENSEVOICE: LocalSttModelSpec = {
	id: "sensevoice", label: "SenseVoice Small",
	repo: "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
	revision: "2365baeacb507f821a0c8120fcee3d484dba7a07",
	mirror: "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca47697f980daa3d16112404174b6b950b514",
	files: [
		{ name: "tokens.txt", size: 315894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
		{ name: "model.int8.onnx", size: 239233841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
	],
};

export const WHISPER_TURBO: LocalSttModelSpec = {
	id: "whisper-turbo", label: "Whisper large-v3-turbo",
	repo: "csukuangfj/sherpa-onnx-whisper-turbo", revision: "2ca6ff69fc878651b770880507669577ac41c2ff",
	mirror: "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-whisper-turbo/resolve/847121dfded570da9bdc59e20f0cbcf3f3535714",
	files: [
		{ name: "turbo-tokens.txt", size: 816730, sha256: "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126" },
		{ name: "turbo-encoder.int8.onnx", size: 674716297, sha256: "b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b" },
		{ name: "turbo-decoder.int8.onnx", size: 361080764, sha256: "20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547" },
	],
};

/** NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0), int8 export by the sherpa-onnx project. */
export const PARAKEET_V3: LocalSttModelSpec = {
	id: "parakeet-tdt-0.6b-v3-int8",
	label: "Parakeet v3",
	repo: "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
	revision: "ed5d745623472f97cfc2e6c2916ee248798fc5a8",
	files: [
		{ name: "tokens.txt", size: 93_939, sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d" },
		{ name: "decoder.int8.onnx", size: 11_845_274, sha256: "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5" },
		{ name: "joiner.int8.onnx", size: 6_355_277, sha256: "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98" },
		{ name: "encoder.int8.onnx", size: 652_282_294, sha256: "1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479" },
	],
};

export function modelFileUrl(spec: LocalSttModelSpec, name: string): string {
	return `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${encodeURIComponent(name)}`;
}

export function modelBytes(spec: LocalSttModelSpec): number {
	return spec.files.reduce((total, file) => total + file.size, spec.runtime?.archive.size ?? 0);
}

export const DOWNLOAD_CANCELLED = "Download cancelled";
const DOWNLOAD_TIMEOUT_MS = 60 * 60_000;
const DOWNLOAD_STALL_MS = 60_000;

interface ActiveDownload {
	receivedBytes: number;
	totalBytes: number;
	controller: AbortController;
	promise: Promise<void>;
}

export interface LocalSttModelOptions {
	spec: LocalSttModelSpec;
	dir: string;
	shared?: SharedRuntime;
	fetchImpl?: typeof fetch;
	stallMs?: number;
	timeoutMs?: number;
}

export function createLocalSttModel(options: LocalSttModelOptions) {
	const { spec, dir, shared } = options;
	if (shared && (!spec.runtime || spec.files.length !== 1)) throw Error("Expected one model per shared runtime tier");
	if (!spec.files[0]) throw Error("Expected at least one model file");
	const weight = spec.files[0].name;
	const partial = shared ? path.join(path.dirname(dir), spec.id + ".partial") : `${dir}.partial`;
	const request = options.fetchImpl ?? fetch;
	const totalBytes = modelBytes(spec);
	const bundle = spec.runtime;
	const weightBytes = totalBytes - (bundle?.archive.size ?? 0);
	const downloadSize = () => shared?.available() ? weightBytes : totalBytes;
	const installedFiles = bundle ? [...spec.files, ...bundle.files.map(file => ({ ...file, name: path.join(bundle.folder, file.name) }))] : spec.files;
	const installedBytes = installedFiles.reduce((n, file) => n + file.size, 0);
	let active: ActiveDownload | null = null;
	let lastError: string | undefined;

	// Hashes are verified before publishing; check for missing/truncated files
	// on status/load without re-reading hundreds of MiB on each poll.
	const installed = () => {
		try {
			if (!fs.lstatSync(dir).isDirectory()) return false;
			if (bundle && !matchesBundle(dir, bundle)) return false;
			return spec.files.every((file) => {
				const stat = fs.lstatSync(path.join(dir, file.name));
				return stat.isFile() && stat.size === file.size;
			});
		} catch {
			return false;
		}
	};

	async function fetchFile(file: LocalSttModelFile, target: string, download: ActiveDownload, url: string, source?: string) {
		const signal = download.controller.signal;
		let timer: ReturnType<typeof setTimeout>;
		function resetStallTimer() {
			clearTimeout(timer);
			timer = setTimeout(() => download.controller.abort(new Error("Model download stalled")), options.stallMs ?? DOWNLOAD_STALL_MS);
			timer.unref?.();
		}
		resetStallTimer();
		try {
			let input: Readable;
			if (source) {
				const from = path.join(/* turbopackIgnore: true */ source, file.name);
				const stat = await fs.promises.lstat(from).catch(() => undefined);
				if (!stat?.isFile() || stat.size !== file.size) throw new Error("缺少或无法识别模型文件 " + file.name);
				input = fs.createReadStream(from);
			} else if (bundle) {
				input = Readable.from(readAsset(request, url, file.size, signal));
			} else {
				const res = await request(url, { signal, redirect: "follow" });
				if (!res.ok || !res.body) {
					await res.body?.cancel().catch(() => {});
					throw new Error(`Download failed: HTTP ${res.status}`);
				}
				input = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
			}
			const hash = createHash("sha256");
			let fileBytes = 0;
			const counter = new Transform({
				transform(chunk: Buffer, _encoding, done) {
					resetStallTimer();
					fileBytes += chunk.length;
					if (fileBytes > file.size) return done(new Error("Download is larger than expected"));
					download.receivedBytes += chunk.length;
					hash.update(chunk);
					done(null, chunk);
				},
			});
			await pipeline(
				input,
				counter,
				fs.createWriteStream(target, { flags: "wx" }),
				{ signal },
			);
			if (fileBytes !== file.size) throw new Error("Download ended early");
			if (hash.digest("hex") !== file.sha256) throw new Error("Model integrity check failed (checksum mismatch)");
		} finally {
			clearTimeout(timer!);
		}
	}

	async function run(download: ActiveDownload, source?: string) {
		const signal = download.controller.signal;
		const timer = setTimeout(() => download.controller.abort(new Error("Model download timed out")), options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
		timer.unref?.();
		try {
			fs.rmSync(partial, { recursive: true, force: true });
			fs.mkdirSync(partial, { recursive: true });
			const expanded = bundle && source && fs.lstatSync(path.join(source, bundle.folder), { throwIfNoEntry: false })?.isDirectory();
			if (expanded && !shared?.available()) download.totalBytes = installedBytes;
			for (const file of spec.files) {
				const target = path.join(partial, file.name);
				const before = download.receivedBytes;
				try {
					await fetchFile(file, target, download, modelFileUrl(spec, file.name), source);
				} catch (error) {
					if (source || signal.aborted || !spec.mirror) throw error;
					download.receivedBytes = before;
					fs.rmSync(target, { force: true });
					await fetchFile(file, target, download, spec.mirror + "/" + file.name);
				}
			}
			async function installRuntime() {
				if (!bundle) return;
				download.totalBytes = expanded ? installedBytes : totalBytes;
				if (expanded && source) {
					const target = path.join(partial, bundle.folder);
					await fs.promises.mkdir(target);
					for (const file of bundle.files) {
						await fetchFile(file, path.join(target, file.name), download, bundle.url, path.join(source, bundle.folder));
					}
				} else {
					await fetchFile(bundle.archive, path.join(partial, bundle.archive.name), download, bundle.url, source);
					await unpackRuntime(partial, bundle, signal);
				}
			}
			if (shared) {
				await shared.publish(weight, partial, installRuntime, signal);
				return;
			}
			await installRuntime();
			// Never publish a partial, corrupt or cancelled model.
			signal.throwIfAborted();
			fs.rmSync(dir, { recursive: true, force: true });
			fs.renameSync(partial, dir);
		} finally {
			clearTimeout(timer);
			fs.rmSync(partial, { recursive: true, force: true });
		}
	}

	function download(source?: string): Promise<void> {
		if (active) return active.promise;
		if (installed()) return Promise.resolve();
		lastError = undefined;
		const current: ActiveDownload = { receivedBytes: 0, totalBytes: downloadSize(), controller: new AbortController(), promise: Promise.resolve() };
		shared?.begin(weight);
		current.promise = run(current, source).catch((error: unknown) => {
			const reason = current.controller.signal.aborted ? current.controller.signal.reason : error;
			const message = reason instanceof Error ? reason.message : "Download failed";
			if (message !== DOWNLOAD_CANCELLED) lastError = message.slice(0, 300);
			throw new Error(message);
		}).finally(() => { active = null; shared?.end(weight); });
		active = current;
		return current.promise;
	}

	return {
		spec,
		location: dir,
		async verify() {
			if (!installed() || active) return false;
			for (const file of installedFiles) {
				const hash = createHash("sha256");
				for await (const chunk of fs.createReadStream(path.join(dir, file.name))) hash.update(chunk);
				if (hash.digest("hex") !== file.sha256) return false;
			}
			return true;
		},
		status(): LocalSttModelState {
			if (active) return { state: "downloading", receivedBytes: active.receivedBytes, totalBytes: active.totalBytes };
			if (installed()) return { state: "ready", totalBytes: shared ? weightBytes : installedBytes };
			return { state: "missing", totalBytes: downloadSize(), ...(lastError && { error: lastError }) };
		},
		directory(): string | null {
			return !active && installed() ? dir : null;
		},
		download,
		async remove(): Promise<void> {
			if (active) {
				active.controller.abort(new Error(DOWNLOAD_CANCELLED));
				await active.promise.catch(() => {});
			}
			lastError = undefined;
			if (shared) shared.remove(weight);
			else fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(partial, { recursive: true, force: true });
		},
	};
}

export type LocalSttModel = ReturnType<typeof createLocalSttModel>;
