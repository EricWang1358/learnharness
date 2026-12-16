"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Mic, Square } from "lucide-react";
import { useDictation } from "@/components/dictation";
import { CLOUD, micKey, selectedMic, sources, VoiceSourcePicker } from "./dsh-voice-source";
import {
	BATCH_DICTATION_LANGUAGES, DICTATION_LANGUAGES, DSH_CLIP_SECONDS, GROQ_DICTATION_MODELS, LOCAL_DICTATION_ENGINES,
	batchDictationLanguageHint, dictationKey, isDictationLanguage, isGroqDictationModel,
	isLocalDictationEngine, normalizeBaseUrl, type DictationEngineId, type LocalDictationEngine, type LocalSttStatus,
} from "@/src/core";
import { useDictationActive } from "@/components/dictation-state";
import { useDictationLanguage } from "@/components/dictation-preference";

const mib = (bytes: number) => Math.round(bytes / 1_048_576) + " MiB";

function LocalTrial({ model, disabled }: { model: LocalDictationEngine; disabled: boolean }) {
	const [text, set] = useState("");
	const trial = useDictation({ destination: "explicit", localTrial: model, append: set });
	const capturing = trial.phase === "recording";
	const ready = trial.phase === "idle";
	return <div className="dsh-trial" data-testid="voice-local-trial">
		<div className="dsh-line">
			<button data-testid="voice-trial-toggle" type="button" className="dsh-button" aria-pressed={capturing}
				disabled={ready ? disabled : !capturing} onClick={() => { if (ready) set(""); trial.toggle(); }}>
				{capturing ? <Square size={14} /> : <Mic size={14} />}
				{ready ? "本机试录" : capturing ? "停止并识别" : trial.phase === "connecting" ? "正在连接…" : "正在识别…"}
			</button>
			{trial.active && <button type="button" className="dsh-button" onClick={trial.cancel}>取消</button>}
			{ready && text && <button type="button" className="dsh-button" onClick={() => set("")}>清除结果</button>}
			<small>{capturing ? "正在录音，请说一句话" : "只在此处显示，不填入课堂"}</small>
		</div>
		{trial.error && <p className="dsh-error" role="alert">{trial.error}</p>}
		{text && <output data-testid="voice-trial-text">{text}</output>}
	</div>;
}

type LocalStatus = LocalSttStatus & { location?: string };
function LocalCard({ id, locked, selected, select }: { id: LocalDictationEngine; locked: boolean; selected: boolean; select: () => void }) {
	const [status, setStatus] = useState<LocalStatus>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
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
				if (!res.ok) throw Error();
				const body: LocalStatus = await res.json();
				if (controller.signal.aborted) return;
				setStatus(body);
				if (body.model.state === "downloading") retry = setTimeout(check, 650);
			} catch {
				if (!controller.signal.aborted) { setNotice("读取模型状态失败，正在重试"); retry = setTimeout(check, 3000); }
			}
		}
		void check();
		return () => { controller.abort(); clearTimeout(retry); };
	}, [id, busy]);
	async function action(method: "POST" | "PATCH" | "DELETE", source?: string) {
		if (busy || locked) return;
		setBusy(true); setNotice(""); setDeleting(false);
		const request = ++refresh.current;
		try {
			const res = await fetch(url, { method, ...(source && { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folder: source }) }) });
			if (!res.ok) throw Error();
			const outcome = await res.json();
			if (request !== refresh.current) return;
			if (method === "PATCH") setNotice(outcome.ok ? "模型文件校验通过" : "模型文件不完整，请移除后重新安装");
			else { setStatus(outcome); setImporting(false); }
		} catch { setNotice("操作未完成，请检查模型目录和网络"); }
		finally { setBusy(false); }
	}
	const disabled = busy || locked;
	return <section className="dsh-card" data-testid={"voice-model-" + id}>
		<div className="dsh-line">
			<strong>{sources[id].label}</strong>{ready && <span className="dsh-dot" title="已安装"/>}
			{model && <small>{mib(model.totalBytes)}</small>}
			<div className="dsh-actions">
				{selected ? <span className="inline-flex items-center gap-1 text-sm"><Check size={16}/>已选用</span>
					: ready && <button type="button" className="dsh-primary" disabled={disabled} onClick={select}>选用</button>}
				{model && !ready && <button type="button" disabled={disabled} className="dsh-button" onClick={() => void action(downloading ? "DELETE" : "POST")}>{downloading ? "取消" : "下载安装"}</button>}
			</div>
		</div>
		<p className="dsh-muted">{sources[id].hint}</p>
		{downloading && <><progress className="w-full" value={model.receivedBytes} max={model.totalBytes} aria-label="安装进度"/><small>{mib(model.receivedBytes)} / {mib(model.totalBytes)}</small></>}
		{model?.state === "missing" && model.error && <p role="alert" className="text-sm text-destructive">安装未完成 · {model.error}</p>}
		{model && !downloading && <div className="dsh-line">
			{ready ? <>
				<button type="button" className="dsh-button" disabled={disabled} onClick={() => void action("PATCH")}>{busy ? "处理中…" : "校验文件"}</button>
				<button type="button" className="dsh-danger" disabled={disabled} onClick={() => deleting ? void action("DELETE") : setDeleting(true)}>{deleting ? "确认移除本机副本" : "移除"}</button>
				{deleting && <button type="button" className="dsh-button" onClick={() => setDeleting(false)}>取消</button>}
			</> : <button type="button" className="dsh-button" onClick={() => setImporting(!importing)}>{importing ? "取消导入" : "从已有目录导入"}</button>}
		</div>}
		{!ready && importing && <div className="dsh-editor mt-3">
			<label>包含 ONNX 模型和词表的本机文件夹<input value={folder} onChange={e => setFolder(e.target.value)} placeholder="例如 D:\\StudyHub\\LiveLocal\\models\\sense-voice"/></label>
			<button type="button" disabled={disabled || !folder.trim()} className="dsh-button" onClick={() => void action("POST", folder.trim())}>校验并复制到学习版</button>
		</div>}
		{selected && ready && <LocalTrial model={id} disabled={disabled} />}
		{status?.location && <p className="dsh-muted">{ready ? "已安装" : "安装位置"} · {status.location}</p>}
		{notice && <p role="status" className="text-sm">{notice}</p>}
	</section>;
}

function CloudCard({ id, locked, selected, select }: { id: DictationEngineId; locked: boolean; selected: boolean; select: () => void }) {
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
		}).catch(() => { if (!controller.signal.aborted) setNotice("无法读取服务配置"); });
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
				setPresent(!remove); setSecret("");
			}
			setNotice(remove ? "已清除" : "已保存");
		} catch { setNotice("保存失败，请核对地址、模型和密钥"); }
		finally { setBusy(false); }
	}
	return <section className="dsh-card">
		<div className="dsh-line">
			<strong>{source.label}</strong>
			{selected && <small>已选用</small>}
			<div className="dsh-actions">
				{!selected && <button type="button" className="dsh-button" disabled={locked || busy} onClick={select}>选用</button>}
				<button type="button" className="dsh-button" onClick={() => { setOpen(!open); setSecret(""); }}>{open ? "收起" : "配置"}</button>
			</div>
		</div>
		<p className="dsh-muted">{source.hint}</p>
		{open && <div className="dsh-editor">
			{custom && <><label>服务地址<input type="url" value={url} placeholder="https://example.com/v1" onChange={e => setUrl(e.target.value)}/></label>
				<label>模型 ID<input value={model} onChange={e => setModel(e.target.value)}/></label></>}
			{id === "groq" && <label>模型<select value={pref.section?.groqModel ?? GROQ_DICTATION_MODELS[0]} disabled={locked} onChange={e => {
				if (isGroqDictationModel(e.target.value)) void pref.savePatch({ groqModel: e.target.value });
			}}>{GROQ_DICTATION_MODELS.map(name => <option key={name}>{name}</option>)}</select></label>}
			{environment ? <span>已使用环境变量中的密钥</span> : <label>API 密钥{custom && "（可选）"}
				<input type="password" autoComplete="off" value={secret} placeholder={present ? "已配置 · 输入新密钥可替换" : "输入密钥"} onChange={e => setSecret(e.target.value)}/></label>}
			<div className="dsh-line">
				{source.docs && <a className="text-sm underline" href={source.docs} target="_blank" rel="noopener noreferrer">获取密钥</a>}
				{!environment && <div className="dsh-actions">
					{present && <button type="button" disabled={busy || locked} className="dsh-danger" onClick={() => void save(true)}>清除密钥</button>}
					<button type="button" disabled={busy || locked || (!custom && !secret.trim())} className="dsh-button" onClick={() => void save()}>保存</button>
				</div>}
			</div>
			{notice && <p role="status" className="text-sm">{notice}</p>}
		</div>}
	</section>;
}

export function DshVoiceSettings() {
	const pref = useDictationLanguage();
	const active = useDictationActive();
	const [mic, setMic] = useState(selectedMic);
	const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
	useEffect(() => {
		const media = navigator.mediaDevices;
		if (!media?.enumerateDevices) return;
		const update = () => void media.enumerateDevices().then(list => setDevices(list.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default"))).catch(() => {});
		update();
		media.addEventListener?.("devicechange", update);
		return () => media.removeEventListener?.("devicechange", update);
	}, []);
	const engine = pref.selectedEngine;
	const locked = active || pref.saving || !pref.section;
	const language = pref.language ?? "multi";
	const languageChoices = engine === "deepgram" ? DICTATION_LANGUAGES : BATCH_DICTATION_LANGUAGES;
	const props = (id: DictationEngineId) => ({ id, selected: id === engine, locked, select: () => void pref.savePatch({ engine: id }) });
	return <div className="dsh-panel" data-testid="voice-settings">
		<div className="dsh-line"><strong>语音输入</strong><div className="dsh-actions"><VoiceSourcePicker/></div></div>
		<p className="text-sm">说完点击停止，文字会填入草稿。每次最长 {DSH_CLIP_SECONDS} 秒，修改后自行发送。</p>
		<div className="dsh-card dsh-editor">
			<label>麦克风<select value={mic} disabled={active} onChange={e => { setMic(e.target.value); localStorage.setItem(micKey, e.target.value); }}>
				<option value="">跟随系统</option>
				{devices.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || "麦克风 " + (i+1)}</option>)}
			</select></label>
			{engine && !isLocalDictationEngine(engine) && !["gemini-asr", "siliconflow"].includes(engine) && <label>识别语言
				<select value={engine === "deepgram" ? language : batchDictationLanguageHint(language) ?? "multi"} disabled={locked} onChange={e => {
					if (isDictationLanguage(e.target.value)) void pref.save(e.target.value);
				}}>{languageChoices.map(({ code, label }) => <option key={code} value={code}>{code === "multi" ? "自动识别" : code === "zh" ? "中文" : label}</option>)}</select>
			</label>}
		</div>
		<strong>本机识别</strong>
		<p className="text-sm">语言自动识别。录音留在本机，识别失败也不会自动上传。</p>
		{LOCAL_DICTATION_ENGINES.map(id => <LocalCard key={id} {...props(id)} id={id}/>)}
		<strong>云端服务</strong>
		<p className="text-sm">手动选用后，录音会发送到指定服务，可能产生费用。保存密钥不会自动切换服务。</p>
		{pref.section && CLOUD.map(id => <CloudCard key={id} {...props(id)}/>)}
	</div>;
}
