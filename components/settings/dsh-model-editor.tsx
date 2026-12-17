"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Download, Plus, Trash2 } from "lucide-react";
import type { DshProviderModel, DshRetryPolicy } from "@/src/core";
import { DshPicker } from "../dsh/picker";
import { composingQuestionKey } from "../plugin-question-keys";
import { useUiText } from "../ui-language";

type Model = DshProviderModel;
type Draft = Omit<Model, "contextWindow" | "maxTokens"> & { contextWindow?: string; maxTokens?: string };
export function modelDraft(model: Model): Draft {
	return { ...model, contextWindow: model.contextWindow?.toString(), maxTokens: model.maxTokens?.toString() };
}

function capacity(text?: string) {
	const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text?.trim() ?? "");
	if (!match) return;
	const n = Number(match[1]) * ({ k: 1000, m: 1000000 }[match[2]!.toLowerCase()] ?? 1);
	if (Number.isSafeInteger(n) && n > 0) return n;
}

export function modelValues(rows: Draft[]): Model[] {
	return rows.map(row => ({ ...row, id: row.id.trim(), name: row.name?.trim() || undefined,
		contextWindow: capacity(row.contextWindow), maxTokens: capacity(row.maxTokens) }));
}

export function modelProblem(rows: Draft[], gemini: boolean) {
	if (!rows.length || rows.length > 1024) return "请配置 1 到 1024 个模型";
	if (new Set(rows.map(m => m.id.trim())).size !== rows.length) return "模型 ID 重复";
	for (const row of rows) {
		if (!/^[^\s\x00-\x1f]{1,160}$/.test(row.id.trim())) return "请填写有效的模型 ID";
		if ([row.contextWindow, row.maxTokens].some(n => n?.trim() && !capacity(n))) return "容量须为正整数，可用 K 或 M";
		if (!row.reasoningEfforts) continue;
		const entries = Object.entries(row.reasoningEfforts);
		if (!entries.some(([level]) => level !== "off")) return "请至少选择一个思考强度";
		if (entries.some(([level, v]) => gemini ? level === "off" || level === "max" || level !== v
			: !v?.trim() && !(level === "off" && v === null))) return "请检查思考强度与协议的映射";
	}
}

function Reasoning({ row, change, gemini }: { row: Draft; change: (value: Partial<Draft>) => void; gemini: boolean }) {
	const t = useUiText();
	const efforts = row.reasoningEfforts;
	const mode = efforts === false ? "off" : efforts ? "map" : "inherit";
	const levels = gemini ? ["minimal", "low", "medium", "high", "xhigh"] : ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	return <>
		<label>{t("思考强度")}<DshPicker label={t("思考强度")} value={mode} options={[
			{ value: "inherit", label: t("跟随模型目录") }, { value: "off", label: t("禁用思考") },
			{ value: "map", label: t("自定义强度映射") },
		]} onChange={v => change({ reasoningEfforts: v === "inherit" ? undefined : v === "off" ? false : { medium: "medium" } })} /></label>
		{efforts && <div className="dsh-efforts">{levels.map(level => {
			const checked = Object.hasOwn(efforts, level);
			return <div key={level}>
				<label className="dsh-toggle"><input type="checkbox" checked={checked} onChange={() => {
					const next = { ...efforts };
					if (checked) delete next[level];
					else next[level] = level === "off" ? null : level;
					change({ reasoningEfforts: next });
				}} />{level}</label>
				{checked && !gemini && <input aria-label={t("请求值") + " " + level} value={efforts[level] ?? ""} maxLength={100}
					placeholder={level === "off" ? "null" : level} onChange={e => change({
						reasoningEfforts: { ...efforts, [level]: level === "off" && !e.target.value ? null : e.target.value },
					})} />}
			</div>;
		})}</div>}
	</>;
}

function ModelOptions({ row, change, gemini }: { row: Draft; change: (value: Partial<Draft>) => void; gemini: boolean }) {
	const t = useUiText();
	const input = row.input ?? [];
	return <div className="dsh-model-options">
		<label>{t("显示名称")}<input value={row.name ?? ""} maxLength={256} placeholder={row.id}
			onChange={e => change({ name: e.target.value })} /></label>
		<div className="dsh-pair">
			<label>{t("上下文窗口")}<input value={row.contextWindow ?? ""} placeholder="128K" onChange={e => change({ contextWindow: e.target.value })} /></label>
			<label>{t("最大输出 tokens")}<input value={row.maxTokens ?? ""} placeholder="8K" onChange={e => change({ maxTokens: e.target.value })} /></label>
		</div>
		<div className="dsh-line">{t("输入类型")}
			{(["text", "image"] as const).map(kind => <label key={kind} className="dsh-toggle">
				<input type="checkbox" checked={input.includes(kind)} onChange={e => change({
					input: e.target.checked ? [...input, kind] : input.filter(v => v !== kind),
				})} />{kind === "text" ? t("文本") : t("图片")}</label>)}
			{!input.length && <small>{t("跟随模型目录")}</small>}
		</div>
		<Reasoning row={row} change={change} gemini={gemini} />
	</div>;
}

function Discovery({ fetchModels, rows, update }: {
	fetchModels: () => Promise<Model[]>; rows: Draft[]; update: (rows: Draft[]) => void;
}) {
	const t = useUiText();
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const [list, setList] = useState<Model[]>();
	const [query, search] = useState("");
	const [selected, select] = useState(new Set<string>());
	const [announcement, announce] = useState<{ kind: "found"; count: number } | { kind: "updated" }>();
	const pending = useRef(false);
	const fetchButton = useRef<HTMLButtonElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);

	useLayoutEffect(() => {
		if (list?.length && document.activeElement === fetchButton.current) searchInput.current?.focus();
	}, [list]);
	const visible = list?.filter(m => (m.id + " " + (m.name ?? "")).toLowerCase().includes(query.trim().toLowerCase())) ?? [];
	function toggle(models: Model[], checked: boolean) {
		const next = new Set(selected);
		for (const m of models) {
			if (checked) next.add(m.id);
			else next.delete(m.id);
		}
		select(next);
	}
	async function discover() {
		if (pending.current) return;
		pending.current = true;
		setLoading(true);
		setFailed(false);
		announce(undefined);
		try {
			const models = await fetchModels();
			const found = Array.from(new Map(models.map(m => [m.id, m])).values());
			setList(found);
			announce({ kind: "found", count: found.length });
			search("");
			select(new Set(rows.map(m => m.id.trim())));
		} catch { setFailed(true); }
		finally { pending.current = false; setLoading(false); }
	}
	function closeDiscovery(trigger: HTMLButtonElement, updated = false) {
		if (document.activeElement === trigger) fetchButton.current?.focus();
		setList(undefined);
		announce(updated ? { kind: "updated" } : undefined);
	}
	const status = loading ? t("正在获取…") : announcement?.kind === "updated" ? t("模型列表已更新，保存后生效。")
		: announcement?.kind === "found" ? announcement.count
			? t("已获取模型：{count} 个。").replace("{count}", String(announcement.count)) : t("没有可获取的模型。")
		: "";
	const current = new Set(rows.map(m => m.id.trim()));
	const listed = new Set(list?.map(m => m.id));
	const added = list?.filter(m => selected.has(m.id) && !current.has(m.id)) ?? [];
	const kept = rows.filter(m => m.id.trim() && (!listed.has(m.id.trim()) || selected.has(m.id.trim())));
	const removed = rows.filter(m => m.id.trim()).length - kept.length;
	return <>
		<div className="dsh-line"><strong>{t("模型列表")} · {rows.filter(m => m.id.trim()).length}</strong>
			<button ref={fetchButton} className="dsh-button dsh-actions aria-disabled:opacity-50" type="button"
				aria-disabled={loading || undefined} onClick={discover}>
				<Download size={15} />{loading ? t("正在获取…") : t("获取模型")}</button></div>
		<span role="status" aria-atomic="true" className="sr-only">{status}</span>
		{failed && <span role="alert">{t("无法获取模型，请检查地址、协议和密钥，或手动添加。")}</span>}
		{list && <div className="dsh-discovery">
			<input ref={searchInput} type="search" aria-label={t("搜索可用模型")} placeholder={t("搜索可用模型")} value={query} onChange={e => search(e.target.value)}
				onKeyDown={e => {
					// This field filters live, so Enter must not save the provider.
					if (e.key === "Enter" && !composingQuestionKey(e)) e.preventDefault();
				}} />
			<div className="dsh-line">
				<button type="button" className="dsh-button" onClick={() => toggle(visible, true)}>{t("全选搜索结果")}</button>
				<button type="button" className="dsh-button" onClick={() => toggle(visible, false)}>{t("取消全选")}</button>
			</div>
			<div className="dsh-discovered-list">{!visible.length && t("没有匹配的模型")}
				{visible.map(m => <label key={m.id} className="dsh-toggle"><input type="checkbox" checked={selected.has(m.id)} onChange={e => toggle([m], e.target.checked)} />
					{m.id}{m.name && m.name !== m.id && <small>{m.name}</small>}</label>)}
			</div>
			<div className="dsh-actions">
				<button type="button" className="dsh-button" onClick={e => closeDiscovery(e.currentTarget)}>{t("取消")}</button>
				<button type="button" className="dsh-primary" disabled={!added.length && !removed || !kept.length && !added.length} onClick={e => {
					update([...kept, ...added.map(modelDraft)]);
					closeDiscovery(e.currentTarget, true);
				}}>{t("更新列表")} · +{added.length}{removed > 0 && " / −" + removed}</button>
			</div>
		</div>}
	</>;
}

export function ProviderModels({ rows, update, gemini, scope, fetchModels }: {
	rows: Draft[]; update: (rows: Draft[]) => void; gemini: boolean; scope: string; fetchModels: () => Promise<Model[]>;
}) {
	const t = useUiText();
	const [open, setOpen] = useState(-1);
	const [paste, setPaste] = useState("");
	return <div className="dsh-models">
		<Discovery key={scope} fetchModels={fetchModels} rows={rows} update={next => { setOpen(-1); update(next); }} />
		{rows.map((row, i) => {
			const change = (value: Partial<Draft>) => update(rows.map((m, j) => j === i ? { ...m, ...value } : m));
			const expanded = i === open;
			return <div key={i} className="dsh-model-row">
				<div className="dsh-model-heading">
					<input aria-label={"Model ID " + (i + 1)} placeholder="model-id" maxLength={160}
						value={row.id} onChange={e => change({ id: e.target.value })} />
					<button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? -1 : i)}>
						{t("参数")}<ChevronDown size={15} /></button>
					<button type="button" aria-label={t("删除模型") + " " + row.id}
						onClick={() => { setOpen(-1); update(rows.filter((_, j) => j !== i)); }}><Trash2 size={16} /></button>
				</div>
				{expanded && <ModelOptions row={row} change={change} gemini={gemini} />}
			</div>;
		})}
		<div className="dsh-line">
			<button className="dsh-button dsh-line" type="button" onClick={() => update([...rows, { id: "" }])}><Plus size={15} />{t("添加模型")}</button>
			<details className="dsh-bulk"><summary>{t("批量添加")}</summary>
				<textarea rows={3} placeholder={t("模型 ID（每行一个）")} value={paste} onChange={e => setPaste(e.target.value)} />
				<button type="button" className="dsh-button" disabled={!paste.trim()} onClick={() => {
					const ids = new Set(paste.split(/[,，\n]/).map(v => v.trim()).filter(Boolean));
					for (const row of rows) ids.delete(row.id.trim());
					update([...rows.filter(r => r.id.trim()), ...Array.from(ids, id => ({ id }))]);
					setOpen(-1);
					setPaste("");
				}}>{t("添加到列表")}</button>
			</details>
		</div>
	</div>;
}

export function RetryPolicy({ value, change }: { value?: DshRetryPolicy | null; change: (value: DshRetryPolicy | null) => void }) {
	const t = useUiText();
	const backoff = value?.backoff;
	return <details className="dsh-retry"><summary>{t("请求重试策略")}</summary>
		<div className="dsh-model-options">
			<DshPicker label={t("请求重试策略")} value={value?.mode ?? "default"} options={[
				{ value: "default", label: t("跟随 DSH 默认设置") }, { value: "normal", label: t("按错误类型重试") },
				{ value: "always", label: t("一直重试，直到成功或取消") },
			]} onChange={v => change(v === "default" ? null : { mode: v === "always" ? "always" : "normal", backoff })} />
			{value?.mode === "normal" && <>
				<label>{t("最大重试次数")}<input type="number" min={0} placeholder="5" value={value.maxRetries ?? ""}
					onChange={e => change({ ...value, maxRetries: e.target.value ? e.target.valueAsNumber : undefined })} /></label>
				<label>{t("可重试错误码（逗号分隔）")}<input placeholder="EMPTY_RESPONSE, INVALID_TOOL_ARGUMENTS, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT"
					value={value.retryableCodes?.join(",") ?? ""} onChange={e => change({ ...value, retryableCodes: e.target.value ? e.target.value.split(/[,，]/) : undefined })} /></label>
			</>}
			{value && <div className="dsh-pair">
				{(["initialDelayMs", "maxDelayMs", "jitterRatio"] as const).map((k, i) =>
					<label key={k}>{t(["初次延迟（毫秒）", "最长延迟（毫秒）", "随机抖动比例"][i]!)}
						<input type="number" min={i === 2 ? 0 : 1} max={i === 2 ? 1 : 2147483647} step="any"
							value={backoff?.[k] ?? ""} placeholder={["500", "10000", "0.1"][i]}
							onChange={e => change({ ...value, backoff: { ...backoff, [k]: e.target.value ? e.target.valueAsNumber : undefined } })} />
					</label>)}
			</div>}
		</div>
	</details>;
}
