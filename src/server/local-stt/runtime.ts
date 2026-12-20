/** Native inference lives in a disposable child, never in the server process. */
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import path from "node:path";
import type { QwenDictationEngine } from "../../core/dictation.ts";
import { LOCAL_STT_MAX_BYTES, type LocalSttRuntimeState } from "../../core/local-stt.ts";

export const LOCAL_STT_IDLE_MS = 5 * 60_000;
export const QWEN_IDLE_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const STOP_TIMEOUT_MS = 10_000;
export const LOCAL_STT_CRASHED = "On-device dictation stopped unexpectedly";

/** No provider keys, credential paths or desktop API secret. */
export function transcriberEnv(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
	const out: Record<string, string | undefined> = {};
	for (const name of ["ELECTRON_RUN_AS_NODE", "PATH", "Path", "SystemRoot", "TMPDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "NODE_ENV"]) {
		if (env[name] !== undefined) out[name] = env[name];
	}
	return out as NodeJS.ProcessEnv;
}

type Reply = { id?: number; text?: string; error?: string; state?: LocalSttRuntimeState };
interface Worker {
	proc: ChildProcess;
	closed: Promise<void>;
	stopping: boolean;
	pending?: { id: number; resolve: (text: string) => void; reject: (error: Error) => void };
}

export interface LocalTranscriberOptions {
	qwen?: boolean | QwenDictationEngine;
	workerPath?: string;
	idleMs?: number;
	timeoutMs?: number;
	stopTimeoutMs?: number;
	forkImpl?: (modulePath: string, args: readonly string[], options: ForkOptions) => ChildProcess;
}

function waitForClose(worker: Worker, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		worker.closed.then(() => {
			signal.removeEventListener("abort", abort);
			resolve();
		});
	});
}

export function createLocalTranscriber(options: LocalTranscriberOptions = {}) {
	const workerPath = options.workerPath ?? path.join(/* turbopackIgnore: true */ process.cwd(), "src/server/local-stt", options.qwen ? "qwen-worker.cjs" : "worker.cjs");
	const spawn = options.forkImpl ?? fork;
	let worker: Worker | null = null;
	let nextId = 1;
	let busy = false;
	let operation: AbortController | null = null;
	let stopping = false;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let state: LocalSttRuntimeState = "idle";
	let generation = 0;

	function clearIdle() {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}

	function terminate(current: Worker, error: Error) {
		if (current.stopping) return;
		current.stopping = true;
		current.pending?.reject(error);
		current.pending = undefined;
		// Let the Qwen supervisor reap its CUDA process before it exits.
		// A host crash is covered independently by the IPC disconnect hook.
		if (options.qwen && current.proc.connected) {
			current.proc.send({ type: "stop" }, err => {
				if (err && current.proc.connected) current.proc.disconnect();
			});
		} else current.proc.kill("SIGKILL");
	}

	function armIdle(current: Worker) {
		clearIdle();
		if (current.stopping || busy || current !== worker || state === "loading") return;
		idleTimer = setTimeout(() => terminate(current, new Error("On-device dictation idle")),
			options.idleMs ?? (options.qwen ? QWEN_IDLE_MS : LOCAL_STT_IDLE_MS));
		idleTimer.unref?.();
	}

	function start(): Worker {
		const forkOptions: ForkOptions & { windowsHide: boolean } = {
			env: transcriberEnv(process.env), execArgv: [], serialization: "advanced",
			stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
		};
		const args = typeof options.qwen === "string" ? [options.qwen] : [];
		const proc = spawn(/* turbopackIgnore: true */ workerPath, args, forkOptions);
		let close!: () => void;
		const current: Worker = { proc, stopping: false, closed: new Promise<void>((resolve) => { close = resolve; }) };
		proc.on("message", (message: Reply) => {
			if (options.qwen && message?.state && !current.stopping && worker === current) {
				state = message.state;
				armIdle(current);
				return;
			}
			const waiter = current.pending;
			if (current.stopping || !waiter || message?.id !== waiter.id) return;
			current.pending = undefined;
			if (typeof message.error === "string") waiter.reject(new Error(message.error.slice(0, 300)));
			else if (typeof message.text === "string") waiter.resolve(message.text);
			else waiter.reject(new Error("Invalid on-device transcription response"));
		});
		proc.on("error", () => terminate(current, new Error(LOCAL_STT_CRASHED)));
		proc.on("exit", () => {
			current.stopping = true;
			current.pending?.reject(new Error(LOCAL_STT_CRASHED));
			current.pending = undefined;
		});
		// close also fires after failed spawn, when there is no exit event.
		proc.once("close", () => {
			current.stopping = true;
			current.pending?.reject(new Error(LOCAL_STT_CRASHED));
			current.pending = undefined;
			if (worker === current) {
				worker = null;
				clearIdle();
				if (state !== "failed") state = "idle";
			}
			close();
		});
		worker = current;
		return current;
	}

	async function run(dir: string, pcm: Uint8Array, signal: AbortSignal): Promise<string> {
		if (worker?.stopping) await waitForClose(worker, signal);
		signal.throwIfAborted();
		if (stopping) throw new Error("On-device dictation is stopping");
		const current = worker ?? start();
		const id = nextId++;
		const abort = () => terminate(current, new Error("On-device transcription cancelled or timed out"));
		signal.addEventListener("abort", abort, { once: true });
		try {
			return await new Promise<string>((resolve, reject) => {
				current.pending = { id, resolve, reject };
				try {
					current.proc.send({ id, type: "transcribe", dir, pcm }, (error) => {
						if (error && current.pending?.id === id) terminate(current, new Error(LOCAL_STT_CRASHED));
					});
				} catch {
					terminate(current, new Error(LOCAL_STT_CRASHED));
				}
			});
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	return {
		status: () => state,
		/** Preloading doesn't occupy the clip slot. A simultaneous recording
		 * shares the worker's pending load and can start immediately. */
		async warmup(dir: string) {
			if (!options.qwen) return;
			const request = generation;
			if (worker?.stopping) await waitForClose(worker, AbortSignal.timeout(options.stopTimeoutMs ?? STOP_TIMEOUT_MS));
			if (request !== generation || stopping || busy) return;
			const current = worker ?? start();
			if (state === "loading" || state === "ready") return armIdle(current);
			clearIdle();
			state = "loading";
			try {
				current.proc.send({ type: "warmup", dir }, error => {
					if (error) terminate(current, new Error(LOCAL_STT_CRASHED));
				});
			} catch {
				terminate(current, new Error(LOCAL_STT_CRASHED));
			}
		},
		/** Bounded admission: one clip in flight, no unbounded queue of PCM. */
		async transcribe(dir: string, pcm: Uint8Array, signal: AbortSignal): Promise<string> {
			signal.throwIfAborted();
			if (pcm.byteLength > LOCAL_STT_MAX_BYTES || pcm.byteLength % 2) throw new Error("Invalid on-device audio size");
			if (busy || stopping) throw new Error("On-device dictation is already busy");
			if (!pcm.byteLength) return "";
			busy = true;
			clearIdle();
			operation = new AbortController();
			const deadline = AbortSignal.any([signal, operation.signal, AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)]);
			try {
				return await run(dir, pcm, deadline);
			} finally {
				busy = false;
				operation = null;
				if (worker) armIdle(worker);
			}
		},
		/** Abort current inference and wait for the child's files to close. */
		async stop(): Promise<void> {
			generation++;
			state = "idle";
			clearIdle();
			stopping = true;
			operation?.abort(new Error("On-device dictation stopped"));
			try {
				const current = worker;
				if (!current) return;
				terminate(current, new Error("On-device dictation stopped"));
				await waitForClose(current, AbortSignal.timeout(options.stopTimeoutMs ?? STOP_TIMEOUT_MS));
			} finally {
				stopping = false;
			}
		},
	};
}

type Transcriber = ReturnType<typeof createLocalTranscriber>;
export type LocalTranscriber = Pick<Transcriber, "transcribe" | "stop"> & Partial<Pick<Transcriber, "status" | "warmup">>;

/** Both Qwen tiers use one GPU slot. A tier switch waits for the old CUDA
 * process to close. Deselecting a tier also invalidates queued warmups. */
export function createQwenTranscribers(options: Omit<LocalTranscriberOptions, "qwen"> = {}) {
	let active: { engine: QwenDictationEngine; driver: Transcriber } | undefined;
	let requested: QwenDictationEngine | undefined;
	let revision = 0;
	let closing: Transcriber | undefined;
	let drained: Promise<void> | undefined;

	function drain(): Promise<void> {
		if (!closing) return Promise.resolve();
		// A slow driver can miss the stop deadline. Keep its slot until it
		// actually exits, but let a later mic press retry the close check.
		return drained ??= closing.stop().then(() => { closing = undefined; }).finally(() => { drained = undefined; });
	}

	function release() {
		requested = undefined;
		revision++;
		if (active) {
			closing = active.driver;
			active = undefined;
		}
	}

	return (engine: QwenDictationEngine): LocalTranscriber => {
		async function use<T>(run: (driver: Transcriber) => Promise<T>) {
			if (requested && requested !== engine) release();
			requested = engine;
			const ticket = revision;
			await drain();
			if (ticket !== revision) throw new Error("Voice selection changed");
			active ??= { engine, driver: createLocalTranscriber({ ...options, qwen: engine }) };
			return run(active.driver);
		}
		return {
			status: () => {
				if (active?.engine === engine) return active.driver.status();
				if (requested !== engine) return "idle";
				return closing && !drained ? "failed" : "loading";
			},
			stop: () => {
				if (requested === engine) release();
				return drain();
			},
			warmup: dir => use(driver => driver.warmup(dir)),
			transcribe: (dir, pcm, signal) => use(driver => driver.transcribe(dir, pcm, signal)),
		};
	};
}
