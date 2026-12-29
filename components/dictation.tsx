"use client";

import { useUiText } from "./ui-language";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import { Loader2Icon, MicIcon, XIcon } from "lucide-react";
import { useSettingsDialog } from "@/components/settings/settings-dialog";
import { Hint } from "@/components/ui/hint";
import { DICTATION_SAMPLE_RATE, DSH_CLIP_SECONDS, isLocalDictationEngine, type DictationControls, type LocalDictationEngine } from "@/src/core";
import { selectedMic, VoiceSourcePicker } from "@/components/settings/dsh-voice-source";
import { currentDictationControls, useDictationLanguage } from "@/components/dictation-preference";
import { appendDictation } from "./dictation-draft";
import { setDictationActive } from "@/components/dictation-state";
import { dispatchFocusedPluginShortcut } from "@/components/plugin-input-focus";
import { DICTATION_KEYLESS, DictationSetupError, DictationTransportError, startDictationSession, warmDeepgram, type DictationSession } from "@/components/dictation-engines";
export { isDictationActive } from "@/components/dictation-state";
export { DICTATION_KEYLESS, WARM_TOKEN_TTL_MS, createWarmMinter, type WarmMinter } from "@/components/dictation-engines";

/** Shared recorder: one mic, a fixed destination, meter-only feedback, and
 * one deferred append. Engine sessions own transport and transcription, never
 * the input. The generation guard retires every pending await on cancellation.
 * Preserve the warmed audio graph and the owner's meter tuning. */
const METER_FLOOR_DB = -50;
const dshVoice = process.env.LH_RELEASE_PREFIX === "dsh-";
const METER_CEILING_DB = -10;
export const METER_TICK_MS = 60;
export const METER_CELLS = 48;
export const DEEPGRAM_KEY_ID = "DEEPGRAM_API_KEY";
export const DICTATION_ACTIVE_ELSEWHERE = "Dictation is active elsewhere";

let recordingOwner: symbol | null = null;
let recordingTarget: ((text: string) => unknown) | null = null;
const controllers = new Map<symbol, { primary: boolean; toggle: () => void; cancel: () => void }>();
function toggleGlobalDictation() {
	if (dispatchFocusedPluginShortcut("toggle-dictation")) return;
	for (const controller of controllers.values()) {
		if (controller.primary) { controller.toggle(); return; }
	}
}
function cancelGlobalDictation() {
	if (recordingOwner) controllers.get(recordingOwner)?.cancel();
}
function registerController(id: symbol, controller: { primary: boolean; toggle: () => void; cancel: () => void }) {
	if (controllers.size === 0) {
		window.addEventListener("lh:kbd-toggle-dictation", toggleGlobalDictation);
		window.addEventListener("lh:kbd-cancel-dictation", cancelGlobalDictation);
	}
	controllers.set(id, controller);
	return () => {
		controllers.delete(id);
		if (controllers.size === 0) {
			window.removeEventListener("lh:kbd-toggle-dictation", toggleGlobalDictation);
			window.removeEventListener("lh:kbd-cancel-dictation", cancelGlobalDictation);
		}
	};
}

let sharedCtx: AudioContext | null = null;
let workletModule: Promise<void> | null = null;
function ensureAudioGraph(): { ctx: AudioContext; module: Promise<void> } {
	if (!sharedCtx) sharedCtx = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE });
	if (!workletModule) {
		workletModule = sharedCtx.audioWorklet.addModule("/worklets/pcm-capture.js").catch((error: unknown) => {
			workletModule = null;
			throw error;
		});
	}
	return { ctx: sharedCtx, module: workletModule };
}

export function rmsToMeter(rms: number): number {
	if (rms <= 0) return 0;
	const db = 20 * Math.log10(rms);
	return Math.max(0, Math.min(1, (db - METER_FLOOR_DB) / (METER_CEILING_DB - METER_FLOOR_DB)));
}

export type DraftAppender<Result = void> = (text: string, separator?: DictationControls["separator"]) => Result;
let questionTarget: DraftAppender<void | Promise<void>> | null = null;
let composerTarget: DraftAppender | null = null;
// A reserved answer still owns the mic. Releasing the claim would redirect
// file drops and shortcuts to the hidden chat, and cancel a recording in flight.
const readOnlyTargets = new WeakSet<DraftAppender>();

/** File drops share the default destination with speech. Keep the leading
 *  space that separates a quoted path, even when dictation joins words. */
export function appendToPrimaryInput(text: string): boolean {
	const target = questionTarget ?? composerTarget;
	if (!target || readOnlyTargets.has(target)) return false;
	target(text, "space");
	return true;
}
let dictationFinisher: (() => Promise<void>) | null = null;
export function finishDictation(): Promise<void> {
	return dictationFinisher ? dictationFinisher() : Promise.resolve();
}
export function joinDictation(current: string, final: string, separator = currentDictationControls()?.separator, field?: HTMLElement | null) {
	return appendDictation(current, final, separator, process.env.LH_RELEASE_PREFIX === "dsh-" ? field : null);
}
export function usePluginQuestionDictationTarget(append: DraftAppender<void | Promise<void>>, claimed: boolean) {
	useEffect(() => {
		if (!claimed) return;
		questionTarget = append;
		return () => {
			if (questionTarget === append) {
				if (recordingTarget === append) cancelGlobalDictation();
				questionTarget = null;
			}
		};
	}, [append, claimed]);
}
export function useDictationTarget(append: DraftAppender, claimed: boolean, readOnly = false) {
	useLayoutEffect(() => {
		if (!readOnly) return;
		readOnlyTargets.add(append);
		return () => { readOnlyTargets.delete(append); };
	}, [append, readOnly]);
	useEffect(() => {
		if (claimed) questionTarget = append;
		return () => {
			// A field can own an explicit recording without owning the default mic.
			if (dshVoice && recordingTarget === append) cancelGlobalDictation();
			if (questionTarget === append) questionTarget = null;
		};
	}, [append, claimed]);
}

export type DictationPhase = "idle" | "connecting" | "recording" | "stopping";
type RecordingClock = { started: number; limit: number; countdown: boolean };
export interface DictationDestination { id: string; append: DraftAppender<void | Promise<void>> }
export type Dictation = {
	controls?: ReturnType<typeof currentDictationControls>;
	clock?: RecordingClock;
	phase: DictationPhase;
	destinationId: string;
	blocked?: boolean;
	toggleFor: (destination: DictationDestination) => void;
	finishFor: (destinationId: string) => Promise<void>;
	error: string | null;
	/** Settings destination for missing setup, not a transport failure. */
	setupRow?: string | null;
	levelRef: { current: number };
	active: boolean;
	toggle: () => void;
	stop: () => void;
	/** Wait for the final transcript to reach its original destination. */
	finish: () => Promise<void>;
	cancel: () => void;
	clearError: () => void;
};

export function useDictation({ append, destination = "primary", disabled = false, enabled = true, localTrial }: {
	/** Pin the Settings preview to its installed model, including across preference changes. */
	localTrial?: LocalDictationEngine;
	append: DraftAppender;
	destination?: "primary" | "explicit";
	disabled?: boolean;
	/** No preference reads, credential warm-up, or global hotkeys. */
	enabled?: boolean;
}): Dictation {
	const uiText = useUiText();
	const primary = destination === "primary";
	const owner = useRef(Symbol("dictation")).current;
	const { confirmRecordingConfig, selectedEngine, section } = useDictationLanguage(enabled);
	const [clock, setClock] = useState<RecordingClock>();
	const [phase, setPhaseState] = useState<DictationPhase>("idle");
	const phaseRef = useRef<DictationPhase>("idle");
	const setPhase = useCallback((next: DictationPhase) => {
		phaseRef.current = next;
		if (recordingOwner === owner && next !== "idle") {
			setDictationActive(true, next === "recording" && localTrial ? "trial" : next);
		}
		setPhaseState(next);
	}, [owner, localTrial]);
	const [destinationId, setDestinationId] = useState("main");
	const destinationRef = useRef<DictationDestination | null>(null);
	const disabledRef = useRef(disabled || !enabled);
	disabledRef.current = disabled || !enabled;
	const [error, setError] = useState<string | null>(null);
	const [setupRow, setSetupRow] = useState<string | null>(null);
	const levelRef = useRef(0);
	const appendRef = useRef(append);
	appendRef.current = append;
	useEffect(() => {
		if (!enabled || !primary) return;
		const target: DraftAppender = (text, separator) => appendRef.current(text, separator);
		composerTarget = target;
		return () => { if (composerTarget === target) composerTarget = null; };
	}, [enabled, primary]);

	const controllerRef = useRef<AbortController | null>(null);
	const sessionRef = useRef<DictationSession | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
	const workletRef = useRef<AudioWorkletNode | null>(null);
	const flushRef = useRef<(() => void) | null>(null);
	const captureFailureRef = useRef<{ error: Error } | undefined>(undefined);
	const genRef = useRef(0);
	const waitersRef = useRef<Array<{ resolve: () => void; reject: (error: unknown) => void }>>([]);
	const appendFailureRef = useRef<{ error: unknown } | null>(null);
	const appendPendingRef = useRef(false);
	const selectedRef = useRef(selectedEngine);
	selectedRef.current = localTrial ?? selectedEngine;
	// Warm only the selected streaming engine, not every mounted input.
	useEffect(() => { if (enabled && !localTrial && selectedEngine === "deepgram") warmDeepgram(); }, [enabled, localTrial, selectedEngine]);
	useEffect(() => { if (phaseRef.current === "idle") { setError(null); setSetupRow(null); } }, [selectedEngine]);

	const stopMic = useCallback(() => {
		for (const track of streamRef.current?.getTracks() ?? []) track.stop();
		streamRef.current = null;
		sourceRef.current?.disconnect();
		sourceRef.current = null;
	}, []);

	/** Tear down once; preserve finalized streaming words even on failure. */
	const cleanup = useCallback((text = "", failure?: { error: unknown }, warmNext = true) => {
		const endGen = ++genRef.current;
		const wasOwner = recordingOwner === owner;
		controllerRef.current?.abort(); controllerRef.current = null;
		sessionRef.current?.cancel(); sessionRef.current = null;
		flushRef.current?.(); flushRef.current = null;
		captureFailureRef.current = undefined;
		stopMic();
		workletRef.current?.disconnect(); workletRef.current = null;
		levelRef.current = 0;
		let appended: unknown;
		let deliveryFailure = appendPendingRef.current;
		if (deliveryFailure) failure = { error: new DOMException("Dictation transcript delivery canceled", "AbortError") };
		appendPendingRef.current = false;
		if (text && !deliveryFailure) {
			try { appended = (destinationRef.current?.append ?? appendRef.current)(text); }
			catch (error) { failure = { error }; deliveryFailure = true; }
		}
		const complete = (failed?: { error: unknown }) => {
			if (endGen !== genRef.current) return;
			appendPendingRef.current = false;
			appendFailureRef.current = deliveryFailure && failed ? failed : null;
			if (failed) {
				if (failed.error instanceof DictationSetupError) setSetupRow("dictation");
				setError(failed.error instanceof Error ? failed.error.message : uiText("Dictation failed"));
			}
			if (recordingOwner === owner) {
				recordingOwner = null; recordingTarget = null; setDictationActive(false);
			}
			setPhase("idle");
			for (const waiter of waitersRef.current.splice(0)) {
				if (failed) waiter.reject(failed.error); else waiter.resolve();
			}
			if (warmNext && wasOwner && selectedRef.current === "deepgram") warmDeepgram();
		};
		if (appended && typeof (appended as PromiseLike<unknown>).then === "function") {
			appendPendingRef.current = true;
			setPhase("stopping");
			void Promise.resolve(appended).then(() => complete(failure), (error: unknown) => { deliveryFailure = true; complete({ error }); });
		} else complete(failure);
	}, [owner, setPhase, stopMic]);

	const stop = useCallback(() => {
		if (phaseRef.current !== "recording" && phaseRef.current !== "connecting") return;
		setPhase("stopping");
		const gen = genRef.current;
		const session = sessionRef.current;
		const worklet = workletRef.current;
		// A pending permission/setup with no capture graph has no audio to keep.
		if (!session || !worklet) { cleanup(); return; }
		// Windows can suspend the graph when its last input disappears. Keep
		// it live until the worklet posts its final short frame and acknowledges.
		const finish = (incomplete = false) => {
			if (gen !== genRef.current || workletRef.current !== worklet) return;
			flushRef.current = null;
			// Even without a tail, finish the provider's buffered recording. Show
			// the recovered draft but don't let a pending send/reveal continue.
			if (incomplete) captureFailureRef.current = { error: new Error(uiText("Recording may be incomplete. Review the draft before submitting.")) };
			workletRef.current = null;
			stopMic();
			worklet.disconnect();
			session.finish();
		};
		if (typeof worklet.port.postMessage !== "function") { finish(); return; }
		const timer = setTimeout(() => finish(true), 1000);
		flushRef.current = () => { clearTimeout(timer); finish(); };
		try { worklet.port.postMessage({ type: "flush" }); }
		catch { clearTimeout(timer); finish(true); }
	}, [cleanup, setPhase, stopMic, uiText]);

	const start = useCallback(async (destination?: DictationDestination) => {
		if (disabledRef.current || phaseRef.current !== "idle") return;
		if (recordingOwner !== null && recordingOwner !== owner) { setError(DICTATION_ACTIVE_ELSEWHERE); return; }
		const target = destination ?? { id: "main", append: primary ? questionTarget ?? appendRef.current : (text: string) => appendRef.current(text) };
		if (readOnlyTargets.has(target.append)) return;
		destinationRef.current = target; setDestinationId(target.id);
		recordingOwner = owner; recordingTarget = target.append;
		setError(null); setSetupRow(null); appendFailureRef.current = null;
		setPhase("connecting");
		const gen = ++genRef.current;
		const controller = new AbortController();
		controllerRef.current = controller;
		try {
			const visibleEngine = selectedRef.current;
			const config = await confirmRecordingConfig();
			if (gen !== genRef.current) return;
			if (!config) throw new DictationSetupError(dshVoice ? uiText("请先安装本机模型或配置语音服务") : "Choose a dictation engine in Settings.", "dictation");
			if (localTrial && (config.engine !== localTrial || !isLocalDictationEngine(config.engine))) {
				throw new DictationSetupError(uiText("请重新选用本机模型后试录"), "dictation");
			}
			if (dshVoice && visibleEngine !== config.engine && !isLocalDictationEngine(config.engine)) {
				throw new DictationSetupError(uiText("语音服务已更改，请确认后重新录音"), "dictation");
			}
			const controls = currentDictationControls();
			const session = await startDictationSession(config, {
				ready: () => {
					if (gen !== genRef.current || phaseRef.current !== "connecting") return;
					if (dshVoice) setClock({
						started: performance.now(),
						limit: controls?.clipSeconds ?? DSH_CLIP_SECONDS,
						countdown: controls?.clock === "remaining",
					});
					setPhase("recording");
				},
				limit: () => { if (gen === genRef.current) stop(); },
			}, controller.signal);
			if (gen !== genRef.current) { session.cancel(); return; }
			sessionRef.current = session;
			void session.result.then(text => {
				if (gen === genRef.current) cleanup(text, captureFailureRef.current);
			}, error => {
				if (gen === genRef.current) cleanup(error instanceof DictationTransportError ? error.transcript : "", { error });
			});
			const deviceId = dshVoice ? selectedMic() : "";
			if (dshVoice && !navigator.mediaDevices?.getUserMedia) throw new Error(uiText("未找到麦克风，请检查设备连接和系统权限。"));
			const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...(deviceId && { deviceId: { exact: deviceId } }), channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
				.catch((error: unknown) => {
					if (!dshVoice || !(error instanceof DOMException)) throw error;
					if (error.name === "NotFoundError" || error.name === "OverconstrainedError") {
						throw new Error(deviceId ? uiText("请重新连接麦克风，或在语音设置中切换设备。")
							: uiText("未找到麦克风，请检查设备连接和系统权限。"));
					}
					if (error.name === "NotReadableError") throw new Error(uiText("麦克风暂不可用，请检查是否被其他应用占用。"));
					throw error;
				});
			if (gen !== genRef.current) { for (const track of stream.getTracks()) track.stop(); return; }
			streamRef.current = stream;
			if (dshVoice) for (const track of stream.getTracks()) track.addEventListener?.("ended", () => {
				if (gen === genRef.current && phaseRef.current !== "stopping") cleanup("", { error: new Error(uiText("麦克风断开，请重新录音")) });
			}, { once: true });
			const { ctx, module } = ensureAudioGraph();
			await module;
			if (ctx.state === "suspended") await ctx.resume();
			if (gen !== genRef.current) return;
			const worklet = new AudioWorkletNode(ctx, "pcm-capture");
			workletRef.current = worklet;
			worklet.port.onmessage = (event) => {
				if (gen !== genRef.current || workletRef.current !== worklet) return;
				const msg = event.data as { type: string; rms?: number; buffer?: Int16Array | ArrayBuffer };
				if (msg.type === "flushed") flushRef.current?.();
				else if (msg.type === "level") levelRef.current = msg.rms ?? 0;
				else if (msg.type === "audio" && msg.buffer) session.push(msg.buffer instanceof Int16Array ? msg.buffer : new Int16Array(msg.buffer));
			};
			const source = ctx.createMediaStreamSource(stream);
			sourceRef.current = source;
			source.connect(worklet); worklet.connect(ctx.destination);
			session.connect();
		} catch (error) {
			if (gen !== genRef.current) return;
			if (error instanceof DictationSetupError) {
				// Desktop opens voice setup immediately. Other builds keep
				// their original second-click flow through the keys page.
				cleanup("", { error }, false);
				return;
			}
			const message = error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")
				? (dshVoice ? uiText("请在系统设置中允许麦克风访问") : "Microphone permission denied") : error instanceof Error ? error.message : "Dictation unavailable";
			cleanup("", { error: new Error(message) });
		}
	}, [confirmRecordingConfig, cleanup, localTrial, owner, primary, setPhase, stop, uiText]);

	const cancel = useCallback(() => {
		if (phaseRef.current === "idle") return;
		// A reveal or submit may be awaiting the transcript. Explicitly
		// discarding it must not submit a partial draft or advance the check.
		if (dshVoice || destinationRef.current?.id === "reading") {
			for (const waiter of waitersRef.current.splice(0)) waiter.reject(new DOMException("Recording canceled", "AbortError"));
		}
		cleanup();
	}, [cleanup]);
	useEffect(() => {
		if (dshVoice && disabled) cancel();
	}, [disabled, cancel]);
	useEffect(() => {
		if (phase !== "recording" || !clock) return;
		const timer = setTimeout(stop, clock.limit * 1000 - (performance.now() - clock.started));
		return () => clearTimeout(timer);
	}, [clock, phase, stop]);
	const finishCurrent = useCallback((): Promise<void> => new Promise((resolve, reject) => {
		if (phaseRef.current === "idle") {
			if (appendFailureRef.current) reject(appendFailureRef.current.error); else resolve();
			return;
		}
		waitersRef.current.push({ resolve, reject });
		if (phaseRef.current === "recording" || phaseRef.current === "connecting") stop();
	}), [stop]);
	const finishFor = useCallback((id: string) => destinationRef.current?.id === id ? finishCurrent() : Promise.resolve(), [finishCurrent]);
	// Reading notes and answers travel together on reveal/submit. Side threads
	// still finish independently.
	const finish = useCallback(() => finishFor(destinationRef.current?.id === "reading" ? "reading" : "main"), [finishFor]);
	useEffect(() => {
		if (!enabled || !primary) return;
		dictationFinisher = finish;
		return () => { if (dictationFinisher === finish) dictationFinisher = null; };
	}, [enabled, finish, primary]);
	const toggleFor = useCallback((destination?: DictationDestination) => {
		if (phaseRef.current === "idle") void start(destination);
		else if (phaseRef.current === "recording" || phaseRef.current === "connecting") stop();
	}, [start, stop]);
	const toggle = useCallback(() => toggleFor(), [toggleFor]);
	useEffect(() => enabled ? () => cleanup("", undefined, false) : undefined, [cleanup, enabled]);
	useEffect(() => enabled ? registerController(owner, { primary, toggle, cancel }) : undefined,
		[enabled, owner, primary, toggle, cancel]);
	return { controls: dshVoice ? section?.controls : undefined, clock: phase === "recording" ? clock : undefined, phase, destinationId, toggleFor, finishFor, error, setupRow, levelRef, active: phase !== "idle", toggle, stop, finish, cancel, clearError: () => { setError(null); setSetupRow(null); } };
}

/** Only this label needs a tick. A hidden window or a remounted toolbar
 * catches up from the same start instant as the automatic stop. */
export function DictationClock({ clock }: { clock: RecordingClock }) {
	const uiText = useUiText();
	const [elapsed, setElapsed] = useState(0);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout>;
		function tick() {
			const ms = Math.max(0, performance.now() - clock.started);
			const seconds = Math.min(clock.limit, Math.floor(ms / 1000));
			setElapsed(seconds);
			if (seconds < clock.limit) timer = setTimeout(tick, (seconds + 1) * 1000 - ms);
		}
		tick();
		return () => clearTimeout(timer);
	}, [clock]);
	return <span data-testid="dictation-clock" className="whitespace-nowrap tabular-nums" role="timer"
		title={clock.countdown ? uiText("剩余时长") : uiText("已录时长")}>
		{clock.countdown ? uiText("剩 {n}s").replace("{n}", String(clock.limit - elapsed)) : elapsed + "s"}
	</span>;
}

/** The clock and discard action belong to the field that started the recording. */
export function DictationStatus({ phase, clock, onCancel, cancelId }: Pick<Dictation, "phase" | "clock"> & {
	onCancel: MouseEventHandler<HTMLButtonElement>;
	cancelId: string;
}) {
	const uiText = useUiText();
	return <>
		<span className="inline-flex items-center gap-1.5 text-destructive">
			<span className="size-1.5 rounded-full bg-current" aria-hidden />
			{phase === "stopping" ? uiText("转写中") : phase === "connecting" ? uiText("准备中")
				: clock && <DictationClock clock={clock} />}
		</span>
		<Hint label={uiText("取消本次录音，不填入草稿")} side="top">
			<button type="button" data-testid={cancelId} onClick={onCancel}
				className="-my-1 inline-flex h-6 items-center rounded-md px-1.5 hover:bg-accent hover:text-foreground">
				{uiText("取消")}
			</button>
		</Hint>
	</>;
}

/** A caller with multiple fields keys this by question; unmount cancels delayed results. */
export function VoiceDraftButton({ onText, disabled = false }: { onText: (text: string) => void; disabled?: boolean }) {
	const recording = useDictation({ destination: "explicit", append: onText, disabled });
	return <DictationBar dictation={recording} disabled={disabled} compact />;
}

/** Keep a failed recording from squeezing the source picker or covering
 * the send button. StatsBar can give the message its own full-width row. */
export function dictationStrip(actions: ReactNode, dictation: Dictation, disabled = false) {
	const error = dshVoice && !dictation.active && dictation.error;
	return {
		controls: <>{actions}<DictationBar compact dictation={dictation} disabled={disabled} separateError /></>,
		notice: error ? <DictationNotice error={error} dismiss={dictation.clearError} /> : null,
	};
}

function DictationNotice({ error, dismiss }: { error: string; dismiss: () => void }) {
	const uiText = useUiText();
	return <div data-testid="dictation-notice" className="flex min-w-0 items-start gap-2 rounded-lg bg-destructive/5 px-2 py-1">
		<span role="alert" className="max-h-[68px] min-w-0 flex-1 overflow-y-auto py-1 leading-5 whitespace-normal [overflow-wrap:anywhere]">{error}</span>
		<Hint label={uiText("关闭提示")} side="top">
			<button type="button" aria-label={uiText("关闭提示")} onClick={dismiss}
				className="inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-destructive/10"><XIcon className="size-3.5" /></button>
		</Hint>
	</div>;
}

export function DictationBar({ dictation, disabled = false, compact = false, separateError = false, beforeSettings }: {
	dictation: Dictation; disabled?: boolean; compact?: boolean; separateError?: boolean; beforeSettings?: () => void;
}) {
	const uiText = useUiText();
	const { phase, error, levelRef, toggle, active, clearError, blocked, setupRow } = dictation;
	const { open: openSettings } = useSettingsDialog();
	const row = setupRow ?? (error === DICTATION_KEYLESS ? "dictation" : null);
	useEffect(() => {
		if (!dshVoice || !row || active) return;
		// The preflight failed before the microphone was opened. Let the
		// user install or choose a service, never resume a capture on save.
		clearError();
		beforeSettings?.();
		openSettings("voice");
	}, [row, active, clearError, openSettings, beforeSettings]);
	const [levels, setLevels] = useState<number[]>(() => new Array(METER_CELLS).fill(0));
	const [cellCount, setCellCount] = useState(METER_CELLS);
	const meterRef = useRef<HTMLDivElement | null>(null);
	useEffect(() => {
		if (!active) return;
		setLevels(new Array(METER_CELLS).fill(0));
		const id = setInterval(() => setLevels(ring => [...ring.slice(1), rmsToMeter(levelRef.current)]), METER_TICK_MS);
		return () => clearInterval(id);
	}, [active, levelRef]);
	useEffect(() => {
		if (!active) return;
		const el = meterRef.current;
		if (!el) return;
		const fit = () => setCellCount(Math.max(8, Math.min(METER_CELLS, Math.floor(el.clientWidth / 4))));
		fit();
		const ro = new ResizeObserver(fit); ro.observe(el);
		return () => ro.disconnect();
	}, [active]);
	if (!active && dshVoice) {
		const settings = () => { clearError(); beforeSettings?.(); openSettings("voice"); };
		const label = error || uiText("语音输入");
		return <div data-voice-toolbar={dictation.controls?.toolbar ?? "compact"} className="inline-flex h-7 min-w-0 items-center justify-center gap-2 text-muted-foreground">
			<Hint label={label} action={error ? undefined : "toggle-dictation"} side="top">
				<button type="button" aria-label={label} data-testid="dictation-toggle" data-error={error ? "true" : undefined} disabled={disabled || blocked}
					onClick={row ? settings : toggle} className="inline-flex min-w-0 items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-accent disabled:opacity-50">
					<MicIcon className="size-4 shrink-0"/>{(!compact || (error && !separateError)) && <span className="truncate">{label}</span>}
					{compact && (!error || separateError) && dictation.controls?.toolbar === "labeled" && <span className="ds-voice-label">{uiText("语音输入")}</span>}
				</button>
			</Hint>
			<VoiceSourcePicker openSettings={settings} compact={compact}/>
		</div>;
	}
	if (!active) {
		return <Hint label={error ?? uiText("Dictate")} action={error ? undefined : "toggle-dictation"} side="top">
			<button type="button" onClick={() => {
				if (row) { clearError(); openSettings("keys", row); } else toggle();
			}} disabled={disabled || blocked} aria-label={error ? `Dictation failed: ${error}` : uiText("Start dictation")} data-testid="dictation-toggle"
				className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-border/50 bg-card/50 text-xs text-muted-foreground/70 shadow-lg backdrop-blur transition-colors hover:border-border hover:text-muted-foreground">
				<MicIcon className="size-3.5" /><span className="max-w-full truncate">{error ?? uiText("Dictate")}</span>
			</button>
		</Hint>;
	}
	return <div className="flex w-full min-w-0 items-center gap-2" data-testid="dictation-bar">
		<Hint label={dshVoice ? uiText("停止并插入草稿") : uiText("Stop dictation")} binding={dshVoice ? undefined : "escape"} side="top">
			<button type="button" onClick={toggle} disabled={phase === "stopping"} aria-label={dshVoice ? uiText("停止并插入草稿") : uiText("Stop dictation")} data-testid="dictation-toggle"
				className="flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-destructive/10 px-2 text-xs font-medium text-destructive transition-colors hover:bg-destructive/20">
				{phase === "stopping" ? <Loader2Icon className="size-3.5 animate-spin" /> : <MicIcon className="size-3.5" />}
				{dshVoice ? phase === "stopping" ? uiText("转写中") : phase === "connecting" ? uiText("准备中")
					: <span>{uiText("停止 ·")} {dictation.clock && <DictationClock clock={dictation.clock} />}</span> : uiText("Stop")}
			</button>
		</Hint>
		{dshVoice && <Hint label={uiText("取消本次录音，不填入草稿")} binding="escape" side="top">
			<button type="button" data-testid="dictation-cancel" className="shrink-0 text-xs"
				onClick={dictation.cancel}>{uiText("取消")}</button>
		</Hint>}
		<span className="size-1.5 shrink-0 animate-pulse rounded-full bg-destructive" aria-hidden />
		<div ref={meterRef} className="flex h-4 min-w-0 flex-1 items-center gap-[2px]" data-testid="dictation-meter">
			{levels.slice(-cellCount).map((v, i) => <span key={i} className="min-w-0 flex-1 rounded-full bg-foreground/40" style={{ height: `${2 + Math.round(v * 14)}px` }} />)}
		</div>
	</div>;
}
