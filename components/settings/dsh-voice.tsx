"use client";
import { DshPicker } from "../dsh/picker";

import { useUiText } from "../ui-language";
import { useEffect, useRef, useState } from "react";
import { notifySettingsSaved } from "@/components/settings-signal";
import { Check, Mic, Square } from "lucide-react";
import { DictationClock, useDictation } from "@/components/dictation";
import { CLOUD, micKey, selectedMic, sources, VoiceSourcePicker } from "./dsh-voice-source";
import {
	BATCH_DICTATION_LANGUAGES, DICTATION_LANGUAGES, DSH_CLIP_SECONDS, DSH_CLIP_LIMITS, GROQ_DICTATION_MODELS, LOCAL_DICTATION_ENGINES,
	type DictationControls,
	batchDictationLanguageHint, dictationKey, isDictationLanguage, isGroqDictationModel,
	isLocalDictationEngine, isQwenDictationEngine, normalizeBaseUrl, type DictationEngineId, type LocalDictationEngine, type LocalSttStatus,
} from "@/src/core";
import { useDictationActive } from "@/components/dictation-state";
import { useDictationLanguage } from "@/components/dictation-preference";
import { PreferenceReset } from "./preference-reset";
import { QwenOptions } from "./qwen-options";

const mib = (bytes: number) => Math.round(bytes / 1_048_576) + " MiB";

function LocalTrial({ model, disabled }: { model: LocalDictationEngine; disabled: boolean }) {
	const uiText = useUiText();
	const [text, set] = useState("");
	const trial = useDictation({ destination: "explicit", localTrial: model, append: set });
	const capturing = trial.phase === "recording";
	const ready = trial.phase === "idle";
	return <div className="dsh-trial" data-testid="voice-local-trial">
		<div className="dsh-line">
			<button data-testid="voice-trial-toggle" type="button" className="dsh-button" aria-pressed={capturing}
				disabled={ready ? disabled : !capturing} onClick={() => { if (ready) set(""); trial.toggle(); }}>
				{capturing ? <Square size={14} /> : <Mic size={14} />}
				{ready ? uiText("本机试录") : capturing ? uiText("停止并识别") : trial.phase === "connecting" ? uiText("正在连接…") : uiText("正在识别…")}
				{trial.clock && <DictationClock clock={trial.clock} />}
			</button>
			{trial.active && <button type="button" className="dsh-button" onClick={trial.cancel}>{uiText("取消")}</button>}
			{ready && text && <button type="button" className="dsh-button" onClick={() => set("")}>{uiText("清除结果")}</button>}
			<small>{capturing ? uiText("正在录音，请说一句话") : uiText("只在此处显示，不填入课堂")}</small>
		</div>
		{trial.error && <p className="dsh-error" role="alert">{trial.error}</p>}
		{text && <output data-testid="voice-trial-text">{text}</output>}
	</div>;
}

type LocalStatus = LocalSttStatus & { location?: string };
type LocalProps = {
	id: LocalDictationEngine; locked: boolean; selected: boolean; select: () => void; preload: boolean;
};
function useLocalModel(props: LocalProps) {
	const { id, selected, locked, preload } = props;
	const uiText = useUiText();
	const qwen = isQwenDictationEngine(id);
	const watchQwen = qwen && selected && !locked;
	const [unsupported, setUnsupported] = useState(false);
	const [status, setStatus] = useState<LocalStatus>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [pollFailed, setPollFailed] = useState(false);
	const [folder, setFolder] = useState("");
	const [importing, setImporting] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const refresh = useRef(0);
	const model = status?.model;
	const downloading = model?.state === "downloading";
	const ready = model?.state === "ready";
	const url = "/api/stt/local/model?engine=" + id;
	useEffect(() => {
		if (busy) return;
		const controller = new AbortController();
		let retry: ReturnType<typeof setTimeout> | undefined;
		async function check() {
			try {
				const res = await fetch("/api/stt/local?engine=" + id, { signal: controller.signal, cache: "no-store" });
				if (qwen && res.status === 409) {
					if (!controller.signal.aborted) setUnsupported(true);
					return;
				}
				if (!res.ok) throw Error();
				const body: LocalStatus = await res.json();
				if (controller.signal.aborted) return;
				if (body.model.state !== (status?.model.state ?? "missing")) notifySettingsSaved("dictation");
				setStatus(body);
				setPollFailed(false);
				if (body.model.state === "downloading" || body.runtime === "loading") retry = setTimeout(check, 650);
				// A quick off/on can report idle until the previous worker has exited.
				// Reading status never loads the model or extends its idle timeout.
				else if (watchQwen && body.model.state === "ready") retry = setTimeout(check, 5000);
			} catch {
				if (!controller.signal.aborted) { setPollFailed(true); retry = setTimeout(check, 3000); }
			}
		}
		void check();
		return () => { controller.abort(); clearTimeout(retry); };
	}, [id, busy, status?.model.state, qwen, watchQwen, preload]);
	async function action(method: "POST" | "PATCH" | "DELETE", source?: string) {
		if (busy || locked) return;
		setBusy(true); setNotice(""); setDeleting(false);
		const request = ++refresh.current;
		try {
			const res = await fetch(url, { method, ...(source && { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folder: source }) }) });
			if (!res.ok) throw Error();
			const outcome = await res.json();
			if (request !== refresh.current) return;
			if (method === "PATCH") setNotice(outcome.ok ? uiText("模型文件校验通过") : uiText("模型文件不完整，请移除后重新安装"));
			else { setStatus(outcome); setImporting(false); notifySettingsSaved("dictation"); }
		} catch { setNotice(uiText("操作未完成，请检查模型目录和网络")); }
		finally { setBusy(false); }
	}
	return {
		...props, disabled: busy || locked, qwen, unsupported, model, status, downloading, ready, action, busy,
		folder, setFolder, importing, setImporting, deleting, setDeleting, pollFailed, notice,
	};
}

type LocalControl = ReturnType<typeof useLocalModel>;

function ModelControls({ control, shared, last }: { control: LocalControl; shared?: boolean; last?: boolean }) {
	const uiText = useUiText();
	const { id, qwen, selected, select, status, ready, disabled, model, downloading, action, busy, deleting,
		setDeleting, importing, setImporting, folder, setFolder, notice, pollFailed } = control;
	const label = qwen ? uiText(id === "qwen3-asr-q4" ? "Q4_K 轻量" : "Q8 高精度") : uiText(sources[id].label);
	return <>
		<div className="dsh-line">
			<strong>{label}</strong>{ready && <span className="dsh-dot" title={uiText("已安装")}/>}
			{qwen ? status?.weightBytes && <small>{(status.weightBytes / 1e9).toFixed(2)} GB</small> : model && <small>{mib(model.totalBytes)}</small>}
			<div className="dsh-actions">
				{selected && ready ? <span className="inline-flex items-center gap-1 text-sm"><Check size={16}/>{uiText("已选用")}</span>
					: ready && <button type="button" className="dsh-primary" disabled={disabled} onClick={select}>{uiText("选用")}</button>}
				{model && !ready && <button type="button" disabled={disabled} className="dsh-button" onClick={() => void action(downloading ? "DELETE" : "POST")}>{downloading ? uiText("取消") : uiText("下载安装")}</button>}
			</div>
		</div>
		{!qwen && <p className="dsh-muted">{uiText(sources[id].hint)}</p>}
		{model?.state === "downloading" && <><progress className="w-full" value={model.receivedBytes} max={model.totalBytes} aria-label={uiText("安装进度")}/><small>{mib(model.receivedBytes)} / {mib(model.totalBytes)}</small></>}
		{model?.state === "missing" && model.error && <p role="alert" className="text-sm text-destructive">{uiText("安装未完成 ·")} {model.error}</p>}
		{model && !downloading && <div className="dsh-line">
			{ready ? <>
				<button type="button" className="dsh-button" disabled={disabled} onClick={() => void action("PATCH")}>{busy ? uiText("处理中…") : uiText("校验文件")}</button>
				<button type="button" className="dsh-danger" disabled={disabled} onClick={() => deleting ? void action("DELETE") : setDeleting(true)}>{deleting ? uiText("确认移除本机副本") : uiText("移除")}</button>
				{deleting && <button type="button" className="dsh-button" onClick={() => setDeleting(false)}>{uiText("取消")}</button>}
			</> : <button type="button" className="dsh-button" onClick={() => setImporting(!importing)}>{importing ? uiText("取消导入") : uiText("从已有目录导入")}</button>}
		</div>}
		{deleting && last && <p className="dsh-muted">{uiText("共用的 CUDA 运行库也会一并移除。")}</p>}
		{!ready && !downloading && importing && <div className="dsh-editor mt-3">
			<label>{qwen ? uiText(shared ? "包含 GGUF 模型的文件夹" : "包含 GGUF 模型和 CrispASR 运行包的文件夹") : uiText("包含 ONNX 模型和词表的本机文件夹")}
				<input value={folder} onChange={e => setFolder(e.target.value)} placeholder={qwen ? "D:\\Models\\Qwen3-ASR" : "例如 D:\\StudyHub\\LiveLocal\\models\\sense-voice"}/></label>
			{qwen && <div className="dsh-muted font-mono">{status?.weightFile}{!shared && <><br/>crispasr-windows-x86_64-cuda13.zip</>}</div>}
			<button type="button" disabled={disabled || !folder.trim()} className="dsh-button" onClick={() => void action("POST", folder.trim())}>{uiText("校验并复制到学习版")}</button>
		</div>}
		{!qwen && selected && ready && <LocalTrial model={id} disabled={disabled} />}
		{!qwen && status?.location && <p className="dsh-muted">{ready ? uiText("已安装") : uiText("安装位置")} · {status.location}</p>}
		{notice && <p role="status" className="text-sm">{notice}</p>}
		{pollFailed && !busy && <p role="status" className="text-sm">{uiText("读取模型状态失败，正在重试")}</p>}
	</>;
}

function LocalCard(props: LocalProps) {
	const control = useLocalModel(props);
	return <section className="dsh-card" data-testid={"voice-model-" + props.id}>
		<ModelControls control={control}/>
	</section>;
}

function QwenCard({ light, full }: { light: LocalProps; full: LocalProps }) {
	const uiText = useUiText();
	const q4 = useLocalModel(light);
	const q8 = useLocalModel(full);
	const active = [q4, q8].find(tier => tier.selected && tier.ready);
	const shared = q4.ready || q8.ready || !!(q4.status?.runtimeInstalled && q8.status?.runtimeInstalled);
	const unsupported = q4.unsupported || q8.unsupported;
	const location = q4.status?.location || q8.status?.location;
	return <section className="dsh-card ds-qwen-card" data-testid="voice-model-qwen3-asr">
		<div className="dsh-line"><strong>Qwen3-ASR 1.7B</strong><small>NVIDIA CUDA 13</small></div>
		<p className="dsh-muted">{uiText(sources["qwen3-asr"].hint)}</p>
		{!unsupported && <>
			{[q4, q8].map(tier => <div key={tier.id} className="ds-qwen-tier" data-testid={"voice-tier-" + tier.id}
				data-selected={tier === active} role="group" aria-label={sources[tier.id].label}>
				<ModelControls control={tier} shared={shared} last={tier.ready && ![q4, q8].some(other => other !== tier && (other.ready || other.downloading))}/>
			</div>)}
			<p className="dsh-muted">{uiText(q4.ready && q8.ready ? "两档共用一份 CUDA 运行库，只加载选中的一档。"
				: shared ? "已安装 CUDA 运行库，添加另一档只需下载权重。" : "首次安装会额外下载约 615 MB 的 CUDA 运行库，两档共用。")}</p>
		</>}
		<QwenOptions enabled={!!active} preload={!!active?.preload} locked={!!active?.disabled}
			runtime={active?.status?.runtime} unsupported={unsupported}/>
		{active && <LocalTrial key={active.id} model={active.id} disabled={active.disabled}/>}
		{location && <p className="dsh-muted">{uiText("安装位置")} · {location}</p>}
	</section>;
}

function CloudCard({ id, locked, selected, select }: { id: DictationEngineId; locked: boolean; selected: boolean; select: () => void }) {
	const uiText = useUiText();
	const pref = useDictationLanguage();
	const source = sources[id];
	const [open, setOpen] = useState(selected);
	const [secret, setSecret] = useState("");
	const [present, setPresent] = useState(false);
	const [environment, setEnvironment] = useState(false);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [url, setUrl] = useState(pref.section?.customBaseUrl ?? "");
	const [model, setModel] = useState(pref.section?.customModel ?? "");
	const keyId = dictationKey(id);
	const custom = id === "custom";
	const endpoint = custom ? "/api/stt/custom-key" : "/api/keys";
	useEffect(() => {
		if (selected) setOpen(true);
	}, [selected]);
	useEffect(() => {
		if (!open) return;
		const controller = new AbortController();
		void fetch(endpoint, { signal: controller.signal, cache: "no-store" }).then(async r => {
			if (!r.ok) throw Error();
			const result = await r.json();
			if (controller.signal.aborted) return;
			const key = result.keys?.find((s: { id: string }) => s.id === keyId);
			setPresent(custom ? result.keyPresent : !!key?.present);
			setEnvironment(key?.source === "env");
		}).catch(() => { if (!controller.signal.aborted) setNotice(uiText("无法读取服务配置")); });
		return () => controller.abort();
	}, [open, custom, keyId, endpoint]);
	async function save(remove = false) {
		if (busy || locked) return;
		setBusy(true); setNotice("");
		try {
			const baseUrl = normalizeBaseUrl(url);
			if (custom && !remove) {
				if (!baseUrl || !model.trim() || !await pref.savePatch({ customBaseUrl: baseUrl, customModel: model.trim() })) throw Error();
				if (baseUrl !== pref.section?.customBaseUrl) setPresent(false);
				setUrl(baseUrl);
			}
			if (secret.trim() || remove) {
				const res = await fetch(custom ? endpoint : endpoint + "/" + keyId, {
					method: remove ? "DELETE" : "PUT", headers: { "Content-Type": "application/json" },
					body: JSON.stringify(custom ? { baseUrl, key: remove ? undefined : secret.trim() } : remove ? {} : { value: secret.trim() }),
				});
				if (!res.ok) throw Error();
				setPresent(!remove); setSecret(""); notifySettingsSaved("keys");
			}
			setNotice(remove ? uiText("已清除") : uiText("已保存"));
		} catch { setNotice(uiText("保存失败，请核对地址、模型和密钥")); }
		finally { setBusy(false); }
	}
	return <section className="dsh-card">
		<div className="dsh-line">
			<strong>{uiText(source.label)}</strong>
			{selected && <small>{uiText("已选用")}</small>}
			<div className="dsh-actions">
				{!selected && pref.availableEngines?.includes(id) && <button type="button" className="dsh-button" disabled={locked || busy} onClick={select}>{uiText("选用")}</button>}
				<button type="button" className="dsh-button" onClick={() => { setOpen(!open); setSecret(""); }}>{open ? uiText("收起") : uiText("配置")}</button>
			</div>
		</div>
		<p className="dsh-muted">{uiText(source.hint)}</p>
		{open && <div className="dsh-editor">
			{custom && <><label>{uiText("服务地址")}<input type="url" value={url} placeholder="https://example.com/v1" onChange={e => setUrl(e.target.value)}/></label>
				<label>{uiText("模型 ID")}<input value={model} onChange={e => setModel(e.target.value)}/></label></>}
			{id === "groq" && <label>{uiText("模型")}<DshPicker label={uiText("模型")} value={pref.section?.groqModel ?? GROQ_DICTATION_MODELS[0]} disabled={locked} onChange={v => {
				if (isGroqDictationModel(v)) void pref.savePatch({ groqModel: v });
			}} options={GROQ_DICTATION_MODELS.map(name => ({ value: name, label: name }))} /></label>}
			{environment ? <span>{uiText("已使用环境变量中的密钥")}</span> : <label>{uiText("API 密钥")}{custom && uiText("（可选）")}
				<input type="password" autoComplete="off" value={secret} placeholder={present ? uiText("已配置 · 输入新密钥可替换") : uiText("输入密钥")} onChange={e => setSecret(e.target.value)}/></label>}
			<div className="dsh-line">
				{source.docs && <a className="text-sm underline" href={source.docs} target="_blank" rel="noopener noreferrer">{uiText("获取密钥")}</a>}
				{!environment && <div className="dsh-actions">
					{present && <button type="button" disabled={busy || locked} className="dsh-danger" onClick={() => void save(true)}>{uiText("清除密钥")}</button>}
					<button type="button" disabled={busy || locked || (!custom && !secret.trim())} className="dsh-button" onClick={() => void save()}>{uiText("保存")}</button>
				</div>}
			</div>
			{notice && <p role="status" className="text-sm">{notice}</p>}
		</div>}
	</section>;
}

function VoiceControls({ controls, locked, saving, save }: {
	controls?: DictationControls;
	locked: boolean;
	saving: boolean;
	save: (controls?: DictationControls) => Promise<boolean>;
}) {
	const uiText = useUiText();
	const patch = (delta: DictationControls) => void save({ ...controls, ...delta });
	return <div className="dsh-card dsh-editor" data-testid="voice-controls">
		<div className="dsh-line">
			<strong>{uiText("录音与底栏")}</strong>
			<PreferenceReset name={uiText("录音与底栏")} testId="voice-reset" value={controls} disabled={locked || saving} change={save}
				title={uiText("仅重置本组，不更改麦克风或识别服务。")} />
		</div>
		<div className="ds-voice-options">
			<label>{uiText("自动停止录音")}
				<DshPicker testId="voice-duration" label={uiText("自动停止录音")} disabled={locked} busy={saving}
					value={String(controls?.clipSeconds ?? DSH_CLIP_SECONDS)}
					onChange={value => patch({ clipSeconds: DSH_CLIP_LIMITS.find(n => String(n) === value) })}
					options={DSH_CLIP_LIMITS.map(n => ({ value: String(n), label: n + " " + uiText("秒") }))} />
			</label>
			<label>{uiText("录音计时")}
				<DshPicker testId="voice-clock" label={uiText("录音计时")} disabled={locked} busy={saving}
					value={controls?.clock ?? "elapsed"} onChange={clock => {
						if (clock === "elapsed" || clock === "remaining") patch({ clock });
					}} options={[
						{ value: "elapsed", label: uiText("已录时长") },
						{ value: "remaining", label: uiText("剩余时长") },
					]} />
			</label>
			<label>{uiText("追加语音时")}
				<DshPicker testId="voice-separator" label={uiText("追加语音时")} disabled={locked} busy={saving}
					value={controls?.separator ?? "space"} onChange={separator => {
						if (separator === "space" || separator === "newline" || separator === "none") patch({ separator });
					}} options={[
						{ value: "space", label: uiText("空一格") }, { value: "newline", label: uiText("另起一行") },
						{ value: "none", label: uiText("紧接原文") },
					]} />
			</label>
			<label>{uiText("底栏语音按钮")}
				<DshPicker testId="voice-toolbar" label={uiText("底栏语音按钮")} disabled={locked} busy={saving}
					value={controls?.toolbar ?? "compact"} onChange={toolbar => {
						if (toolbar === "compact" || toolbar === "labeled" || toolbar === "minimal") patch({ toolbar });
					}} options={[
						{ value: "compact", label: uiText("图标和来源") },
						{ value: "labeled", label: uiText("宽屏显示文字") },
						{ value: "minimal", label: uiText("隐藏设置图标") },
					]} />
			</label>
		</div>
		<label className="flex items-center gap-2">
			<input type="checkbox" data-testid="voice-reading-mic" checked={controls?.readingMic ?? true}
			disabled={locked} aria-disabled={saving || undefined}
			onChange={e => { if (!saving) patch({ readingMic: e.currentTarget.checked }); }}/>
			{uiText("在阅读思路旁显示麦克风")}
		</label>
		<p className="text-xs text-muted-foreground">{uiText("点一次开始，再点一次结束。题目展开后，上方麦克风填入阅读思路，底栏麦克风用于作答。")}</p>
	</div>;
}

function MicrophonePicker({ active }: { active: boolean }) {
	const uiText = useUiText();
	const [mic, setMic] = useState(selectedMic);
	const [devices, setDevices] = useState<MediaDeviceInfo[]>();
	const [saveFailed, setSaveFailed] = useState(false);
	useEffect(() => {
		const media = navigator.mediaDevices;
		let generation = 0;
		const update = async () => {
			const current = ++generation;
			const list = await media?.enumerateDevices?.().catch(() => []);
			if (generation === current) setDevices((list ?? []).filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default"));
		};
		update();
		media?.addEventListener?.("devicechange", update);
		return () => { generation++; media?.removeEventListener?.("devicechange", update); };
	}, []);
	// The list can be incomplete until the OS grants access. Keep the exact
	// selection across disconnects instead of switching the recording device.
	const missing = !!mic && devices !== undefined && !devices.some(d => d.deviceId === mic);
	const select = (next: string) => {
		try {
			if (next) localStorage.setItem(micKey, next);
			else localStorage.removeItem(micKey);
			setMic(next);
			setSaveFailed(false);
		} catch {
			// Recording reads the persisted choice. Don't show an unsaved device.
			setSaveFailed(true);
		}
	};
	return <>
		<label>{uiText("麦克风")}<DshPicker testId="voice-device" label={uiText("麦克风")} value={mic} disabled={active} onChange={select}
			options={[{ value: "", label: uiText("跟随系统") },
				...(missing ? [{ value: mic, label: uiText("未检测到已选设备"), disabled: true }] : []),
				...(devices ?? []).map((d, i) => ({ value: d.deviceId, label: d.label || uiText("麦克风") + " " + (i+1) }))]} /></label>
		{saveFailed && <p role="alert" className="text-sm text-destructive">{uiText("未能保存麦克风选择，仍使用原设置。")}</p>}
		{missing && <p role="status" data-testid="voice-device-missing" className="text-sm">
			{uiText("请检查麦克风连接和系统权限，或选择其他设备。不会自动切换麦克风。")}
		</p>}
	</>;
}

export function DshVoiceSettings() {
	const uiText = useUiText();
	const pref = useDictationLanguage();
	const active = useDictationActive();
	const engine = pref.selectedEngine;
	const locked = active || pref.saving || !pref.section;
	const language = pref.language ?? "multi";
	const languageChoices = engine === "deepgram" ? DICTATION_LANGUAGES : BATCH_DICTATION_LANGUAGES;
	const props = <T extends DictationEngineId>(id: T) => ({ id, selected: id === engine, locked, select: () => void pref.savePatch({ engine: id }) });
	const local = (id: LocalDictationEngine) => ({ ...props(id), preload: isQwenDictationEngine(id) && pref.section?.qwenPreload === true });
	return <div className="dsh-panel" data-testid="voice-settings">
		<div className="dsh-line"><strong>{uiText("语音输入")}</strong><div className="dsh-actions"><VoiceSourcePicker/></div></div>
		{!pref.error && pref.availableEngines?.length === 0
			? <p className="text-sm">{uiText("先在下方下载或导入本机模型，即可离线转写。也可以手动配置云端服务。")}</p>
			: <p className="text-sm">{uiText("说完点击停止，文字会填入草稿。每次最长")} {pref.section?.controls?.clipSeconds ?? DSH_CLIP_SECONDS} {uiText("秒，修改后自行发送。")}</p>}
		<div className="dsh-card dsh-editor">
			<MicrophonePicker active={active} />
			{engine && !isLocalDictationEngine(engine) && !["gemini-asr", "siliconflow"].includes(engine) && <label>{uiText("识别语言")}
				<DshPicker label={uiText("识别语言")} value={engine === "deepgram" ? language : batchDictationLanguageHint(language) ?? "multi"} disabled={locked} onChange={v => {
					if (isDictationLanguage(v)) void pref.save(v);
				}} options={languageChoices.map(({ code, label }) => ({ value: code, label: code === "multi" ? uiText("自动识别") : code === "zh" ? uiText("中文") : label }))} />
			</label>}
		</div>
		<VoiceControls controls={pref.section?.controls} locked={active || !pref.section}
			saving={pref.saving} save={controls => pref.savePatch({ controls })}/>
		<strong>{uiText("本机识别")}</strong>
		<p className="text-sm">{uiText("语言自动识别。录音留在本机，识别失败也不会自动上传。")}</p>
		{LOCAL_DICTATION_ENGINES.map(id => id === "qwen3-asr"
			? <QwenCard key={id} light={local("qwen3-asr-q4")} full={local(id)}/>
			: !isQwenDictationEngine(id) && <LocalCard key={id} {...local(id)}/> )}
		<strong data-testid="voice-cloud">{uiText("云端服务")}</strong>
		<p className="text-sm">{uiText("手动选用后，录音会发送到指定服务，可能产生费用。保存密钥不会自动切换服务。")}</p>
		{pref.section && CLOUD.map(id => <CloudCard key={id} {...props(id)}/>)}
	</div>;
}
