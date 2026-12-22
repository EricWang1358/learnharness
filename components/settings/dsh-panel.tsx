"use client";
import { DshPicker } from "../dsh/picker";
import { useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";
import { useCallback, useEffect, useRef, useState } from "react";
import { ProviderModels, RetryPolicy, modelDraft, modelProblem, modelValues } from "./dsh-model-editor";
import { Download, Eye, EyeOff, Plus, RotateCw } from "lucide-react";
import type { DshPanel, DshProviderEdit, DshProviderRow, ModelsSettings } from "@/src/core";
import { useModelCatalog } from "@/components/model-catalog";
import { useWorkspace } from "@/components/dsh/workspace";
import { notifySettingsSaved } from "@/components/settings-signal";
const styles = Object.fromEntries("frame panel editor card button actions danger toggle primary error muted dot add line refresh".split(" ").map(name => [name, "dsh-" + name]));

export const dshWindows = process.env.LH_RELEASE_PREFIX === "dsh-";
export const dshFrame = styles.frame;
const official = "deepseek-official";
type Area = "keys" | "account" | "skills" | "presets";

async function request(edit: DshProviderEdit) {
	const read = edit.action === "list";
	const response = await fetch("/api/dsh-providers", {
		cache: "no-store", method: read ? "GET" : "POST", signal: AbortSignal.timeout(30000),
		...(!read && { headers: { "Content-Type": "application/json", "X-LH-Provider-Edit": "1" }, body: JSON.stringify(edit) }),
	});
	if (!response.ok) throw new Error();
	return await response.json() as DshPanel;
}

export function DshOpenFile() {
	const uiText = useUiText();
	const [failed, setFailed] = useState(false);
	return <button className={styles.button} type="button" onClick={() => {
		setFailed(false);
		void request({ action: "open" }).catch(() => setFailed(true));
	}}>{failed ? uiText("打开失败，重试") : uiText("打开配置文件")}</button>;
}

type EditorProps = {
	row?: DshProviderRow; panel: DshPanel; busy: boolean; onCancel: () => void;
	save: (edit: DshProviderEdit) => Promise<void>;
};

function Editor({ row, panel, busy, onCancel, save }: EditorProps) {
	const uiText = useUiText();
	const [id, setId] = useState(row?.id ?? "custom");
	const item = row ?? panel.rows.find(p => p.id === id);
	const custom = id === "custom" || !!row?.custom;
	const [name, setName] = useState(row?.name ?? "");
	const [route, setRoute] = useState(row?.id ?? "");
	const [api, setApi] = useState(row?.api ?? "openai-completions");
	const [url, setUrl] = useState(row?.baseURL ?? "");
	const [models, setModels] = useState(() => (row?.modelDetails ?? [{ id: "" }]).map(modelDraft));
	const [retry, setRetry] = useState<DshProviderRow["retryPolicy"] | null>(row?.retryPolicy);
	const [showKey, setShowKey] = useState(false);
	const [keyVersion, setKeyVersion] = useState(0);
	const gemini = api === "google-generative-ai";
	const problem = custom && modelProblem(models, gemini);
	const [key, setKey] = useState("");
	const [confirm, setConfirm] = useState(false);
	const oldKey = row?.source === "stored";
	const readonly = item?.source === "environment";
	function resetOffers() {
		setModels(rows => rows.map(m => ({ ...m, reasoningOffer: undefined, reasoningDisabled: undefined })));
	}
	const submit = () => {
		if (custom) {
			if (problem) return;
			const modelDetails = modelValues(models);
			const codes = retry?.retryableCodes?.map(s => s.trim()).filter(Boolean);
			void save({ action: row ? "edit" : "add", provider: route.trim(), name, key, api, baseURL: url.trim(),
				modelDetails, vision: modelDetails.some(m => m.input?.includes("image")), models: modelDetails.map(m => m.id),
				retryPolicy: retry ? { ...retry, retryableCodes: codes?.length ? codes : undefined } : retry,
				revision: row?.revision ?? panel.revision });
		} else if (item) void save({ action: "save", provider: item.id, revision: item.revision, key });
	};
	return <form className={styles.editor} onSubmit={e => { e.preventDefault(); e.stopPropagation(); submit(); }}>
		{!row && <label>{uiText("模型提供商")}<DshPicker label={uiText("模型提供商")} value={id} onChange={v => { setKey(""); setShowKey(false); setId(v); }}
			options={[{ value: "custom", label: uiText("自定义") }, ...panel.rows.filter(p => !p.active).map(p => ({ value: p.id, label: p.name }))]} /></label>}
		{custom && <>
			<label>{uiText("名称")}<input value={name} maxLength={100} placeholder={uiText("例如 本机模型")} onChange={e => setName(e.target.value)} /></label>
			<label>{uiText("标识符")}<input value={route} disabled={!!row} required pattern={"[a-z][a-z0-9_\\-]{0,47}"} placeholder={uiText("例如 local-model")} onChange={e => setRoute(e.target.value)} /></label>
			<label>{uiText("API 协议")}<DshPicker label={uiText("API 协议")} value={api} onChange={v => { if (v !== api) resetOffers(); setApi(v); }} options={[
				{ value: "openai-completions", label: "OpenAI Chat Completions" },
				{ value: "openai-responses", label: "OpenAI Responses" },
				{ value: "anthropic-messages", label: "Anthropic Messages" },
				{ value: "google-generative-ai", label: "Google Gemini" },
			]} /></label>
			<label>{uiText("API 地址")}<input type="url" required value={url} placeholder="https://example.com/v1" onChange={e => { resetOffers(); setUrl(e.target.value); }} /></label>
		</>}
		{readonly ? <p>{uiText("此提供商使用环境变量中的密钥。修改后请重启应用。")}</p> : <>
			<div className="dsh-typed-key"><label>{uiText("API 密钥")}<input type={showKey ? "text" : "password"} autoComplete="new-password" value={key} maxLength={4096}
				placeholder={oldKey ? uiText("已保存，留空则保留") : custom ? uiText("本地免密服务可留空") : uiText("输入 API 密钥")}
				required={!custom || (oldKey && url !== row?.baseURL) || (gemini && !oldKey)}
				onChange={e => { setKey(e.target.value); setKeyVersion(v => v + 1); }} /></label>
				<Hint label={uiText(showKey ? "隐藏密钥" : "显示输入的密钥")}>
					<button type="button" aria-label={uiText(showKey ? "隐藏密钥" : "显示输入的密钥")} disabled={!key} onClick={() => setShowKey(!showKey)}>
						{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button>
				</Hint>
			</div>
			{oldKey && url !== row?.baseURL && custom && <p>{uiText("更换服务地址后，请输入新地址对应的密钥。")}</p>}
		</>}
		{custom && <>
			<ProviderModels rows={models} update={setModels} gemini={gemini} api={api} scope={JSON.stringify([url, route, api, keyVersion])}
				fetchModels={async () => (await request({ action: "discover", provider: route.trim(), api, baseURL: url.trim(),
					revision: row?.revision ?? panel.revision, key, existing: !!row })).discovered ?? []} />
			<RetryPolicy value={retry} change={setRetry} />
			{problem && <span role="status" className={styles.muted}>{uiText(problem)}</span>}
		</>}
		<div className={styles.actions}>
			{oldKey && row && <button type="button" disabled={busy} className={styles.danger} onClick={() =>
				confirm ? void save({ action: "clear", provider: id, revision: row.revision }) : setConfirm(true)}>{confirm ? uiText("确认清除密钥") : uiText("清除密钥")}</button>}
			<button type="button" className={styles.button} onClick={onCancel} disabled={busy}>{readonly ? uiText("关闭") : uiText("取消")}</button>
			{!readonly && <button type="submit" disabled={busy || !!problem} className={styles.primary}>{busy ? uiText("保存中…") : uiText("保存")}</button>}
		</div>
	</form>;
}

export function DshSettings({ area = "keys", defaults, onDefault }: {
	area?: Area; defaults?: ModelsSettings; onDefault?: (value: ModelsSettings) => Promise<boolean>;
}) {
	const uiText = useUiText();
	const workspace = useWorkspace();
	const [panel, setPanel] = useState<DshPanel>();
	const [editing, setEditing] = useState("");
	const [removing, setRemoving] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const { catalog, refresh } = useModelCatalog();
	const running = useRef(false);
	const load = useCallback(async (edit: DshProviderEdit) => {
		if (running.current) return;
		running.current = true;
		setBusy(true); setError("");
		try {
			const next = await request(edit);
			setPanel(next);
			if (edit.action !== "list") {
				setEditing(""); setRemoving("");
				if ("provider" in edit || ["import-selected", "signin", "signout"].includes(edit.action)) notifySettingsSaved("keys");
			}
		} catch {
			setError(edit.action === "list" ? uiText("无法连接 DSH 运行时，请刷新重试。") : uiText("DSH 未能完成操作。请检查设置或刷新后重试。"));
		} finally { running.current = false; setBusy(false); }
	}, []);
	useEffect(() => { void load({ action: "list" }); }, [load]);
	const account = panel?.account;
	const waiting = ["initializing", "waiting-browser", "exchanging", "committing"].includes(account?.phase ?? "");
	useEffect(() => {
		if (!waiting || area !== "account") return;
		const timer = setInterval(() => void load({ action: "list" }), 1500);
		return () => clearInterval(timer);
	}, [waiting, load, area]);
	useEffect(() => {
		if (area !== "skills" || !panel || panel.skill || editing) return;
		// DSH indexes skill files asynchronously after a local save.
		const timer = setTimeout(() => void load({ action: "list" }), 1200);
		return () => clearTimeout(timer);
	}, [area, !!panel, !!panel?.skill, editing, load]);
	useEffect(() => { if (account?.signedIn) refresh(); }, [account?.signedIn, refresh]);
	const current = defaults?.strong?.model;
	const primary = catalog?.models.find(m => m.provider === current?.provider && m.id === current?.id);
	const [savingPrimary, setSavingPrimary] = useState(false);
	const choose = async (id: string) => {
		const selected = catalog?.models.find(m => JSON.stringify([m.provider, m.id]) === id);
		if (!onDefault || !selected || savingPrimary) return;
		setSavingPrimary(true);
		try {
			const model = { provider:selected.provider, id:selected.id };
			await onDefault({ ...defaults, strong: { ...defaults?.strong, model } });
		} finally { setSavingPrimary(false); }
	};
	const rows = panel?.rows.filter(r => r.active && (r.source !== "account" || account?.signedIn)) ?? [];
	const cancel = () => { setEditing(""); setRemoving(""); setError(""); };
	const reload = () => { cancel(); void load({ action: "list" }); refresh(); };
	return <section className={styles.panel} aria-busy={busy}>
		{error && <p role="alert" className={styles.error}>{error} <button type="button" onClick={reload}>{uiText("刷新")}</button></p>}
		{!panel && !error && <p role="status">{uiText("正在连接 DSH…")}</p>}
		{panel && (area === "keys" || area === "presets") && !editing && <>
			{panel.imports ? <DesktopImport panel={panel} busy={busy} save={load} onCancel={() => setPanel({ ...panel, imports: undefined })} />
				: <div className={styles.line}>
					{area === "keys" && !!onDefault && !!catalog?.models.length && <label className="dsh-primary-model">
						{uiText("主模型")}
						<DshPicker label={uiText("默认主模型")} description={uiText("用于新课程和 DSH 新会话。不会切换正在使用的模型。")} testId="dsh-default-model" disabled={busy || savingPrimary}
							value={primary ? JSON.stringify([primary.provider, primary.id]) : ""} onChange={choose} options={[
								...(!primary ? [{ value: "", disabled: true, label: current ? uiText("原模型不可用，请重新选择") : uiText("选择主模型") }] : []),
								...catalog.models.map(m => ({ value: JSON.stringify([m.provider, m.id]), label: (m.name || m.id) + " · " + m.provider })),
							]} />
					</label>}
					{panel.importResult && <span role="status" className={styles.muted}>{uiText("已导入")} {panel.importResult.added} {uiText("项 · 更新")} {panel.importResult.updated ?? 0} {uiText("项 · 复制")} {panel.importResult.keys} {uiText("个密钥 · 跳过")} {panel.importResult.skipped} {uiText("项")}</span>}
					<div className={styles.actions}><button type="button" className={styles.button} disabled={busy}
						onClick={() => void load({ action: "import-preview" })}><Download size={15} className="mr-2 inline" />{uiText("从本机 DSH 导入/更新")}</button></div>
				</div>}
		</>}
		{panel && area === "keys" && <>
			{rows.map(row => {
				const models = catalog?.models.filter(m => m.provider === row.id) ?? [];
				const connected = models.length > 0;
				return <article className={styles.card} key={row.id}>
					<div className={styles.line}>
						<strong>{row.name}</strong>{row.custom && <small>{uiText("自定义")}</small>}
						{connected && <span className={styles.dot} aria-label={uiText("已有可选模型")} title={models.map(m => m.id).join("、")} />}
						<div className={styles.actions}>
							{removing === row.id ? <>
								<button type="button" className={styles.button} onClick={cancel}>{uiText("取消")}</button>
								<button type="button" className={styles.danger} disabled={busy} onClick={() => void load({ action: "remove", provider: row.id, revision: row.revision })}>{uiText("确认删除")}</button>
							</> : row.source !== "account" && <>
								<button type="button" className={styles.button} disabled={busy} onClick={() => { cancel(); setEditing(editing === row.id ? "" : row.id); }}>{editing === row.id ? uiText("收起") : uiText("编辑")}</button>
								{row.id !== official && <button type="button" className={styles.danger} disabled={busy} onClick={() => { cancel(); setRemoving(row.id); }}>{uiText("删除")}</button>}
							</>}
						</div>
					</div>
					{editing === row.id && <>
						{connected && !row.custom && <p className={styles.muted}>{uiText("可用模型 ·")} {models.map(m => m.id).join("、")}</p>}
						<Editor row={row} panel={panel} busy={busy} onCancel={cancel} save={load} />
					</>}
				</article>;
			})}
			{editing === "+" ? <article className={styles.card}><Editor panel={panel} busy={busy} onCancel={cancel} save={load} /></article>
				: <button type="button" className={styles.add} disabled={busy} onClick={() => { cancel(); setEditing("+"); }}><Plus size={17}/>{uiText("添加模型提供商")}</button>}
			{!editing && <button type="button" className={styles.refresh} disabled={busy} onClick={reload}><RotateCw size={13}/>{uiText("刷新模型列表")}</button>}
		</>}
		{panel && area === "account" && account && <article className={styles.card}>
			<div className={styles.line}><strong>{uiText("DeepSeek 账号")}</strong><span className={styles.muted}>{account.signedIn ? uiText("已登录") : uiText("未登录")}</span></div>
			{account.balance && <p>{uiText("可用余额")}　{account.balance}</p>}
			{["failed", "expired"].includes(account.phase ?? "") && <p role="alert">{uiText("登录失败或已过期，请重试。")}</p>}
			<div className={styles.actions}>{account.signedIn ? <>
				<button type="button" className={styles.button} disabled={busy} onClick={() => void load({ action: "balance" })}>{uiText("查询余额")}</button>
				<button type="button" className={styles.danger} disabled={busy} onClick={() => removing ? void load({ action: "signout" }) : setRemoving("account")}>{removing ? uiText("确认退出") : uiText("退出登录")}</button>
			</> : waiting ? <>
				{account.url ? <a href={account.url} className={styles.button} target="_blank" rel="noreferrer">{uiText("在浏览器中登录")}</a> : uiText("等待登录…")}
				<button type="button" className={styles.button} onClick={() => void load({ action: "cancel" })}>{uiText("取消")}</button>
			</> : <button type="button" disabled={busy} className={styles.primary} onClick={() => void load({ action: "signin" })}>{uiText("登录 DeepSeek")}</button>}</div>
		</article>}
		{panel && area === "skills" && <>
			<div className={styles.line}><strong>{uiText("可用技能")}</strong><div className={styles.actions}>
				<button type="button" disabled={busy} className={styles.button} onClick={reload}>{uiText("刷新")}</button>
				<button type="button" disabled={busy} className={styles.button} onClick={() => { cancel(); setEditing("+"); }}>{uiText("添加技能")}</button>
			</div></div>
			{editing === "+" && <LibraryEditor area={area} panel={panel} busy={busy} onCancel={cancel} save={load} />}
			{panel.skills.map(s => <article key={s.name} className={styles.card}>
				<div className={styles.line}><strong>{s.name}</strong><small>{uiText(skillSources[s.source] ?? s.source)}</small>
					<div className={styles.actions}><button type="button" disabled={busy} className={styles.button}
						onClick={() => panel.skill?.name === s.name ? reload() : void load({ action: "skill-view", name: s.name })}>
						{panel.skill?.name === s.name ? uiText("收起") : uiText("查看")}</button></div></div>
				{s.description && <p className={styles.muted}>{s.description}</p>}
				{!editing && panel.skill?.name === s.name && (s.editable && panel.skill.version
					? <LibraryEditor area={area} item={s.name} panel={panel} busy={busy} onCancel={reload} save={load} />
					: <pre className="dsh-document">{panel.skill.content}</pre>)}
			</article>)}
		</>}
		{panel && area === "presets" && <>
			<div className={styles.line}>
				<p className={styles.muted}>{uiText("默认预设用于新建的 DSH 原生对话。课堂随教学模式选择工具和分工。")}</p>
				<div className={styles.actions}>
					<button type="button" className={styles.button} onClick={() => {
						if (workspace) workspace.openNative();
						else setError(uiText("请在学习版中打开 DSH 工作区。"));
					}}>{uiText("打开 DSH 工作区")}</button>
				</div>
			</div>
			{editing === "+" ? <LibraryEditor area={area} panel={panel} busy={busy} onCancel={cancel} save={load} />
				: <button type="button" className={styles.add} disabled={busy} onClick={() => { cancel(); setEditing("+"); }}><Plus size={17}/>{uiText("添加 Agent 预设")}</button>}
			{panel.presets.map(p => <article className={styles.card} key={p.id}>
				<div className={styles.line}><strong>{p.name || uiText(presetNames[p.id] || p.id)}</strong>{p.isDefault && <small>{uiText("默认")}</small>}
					{p.editable && <small>{uiText("自定义")}</small>}
					<div className={styles.actions}>
						{!p.isDefault && <button type="button" disabled={busy} className={styles.button}
							onClick={() => void load({ action: "preset-default", id: p.id })}>{uiText("设为默认")}</button>}
						{p.editable && <button type="button" disabled={busy} className={styles.button}
							onClick={() => void load({ action: "preset-view", id: p.id })}>{uiText("编辑")}</button>}
					</div></div>
				{p.description && <p className={styles.muted}>{p.description}</p>}
				{!editing && panel.preset?.id === p.id && <LibraryEditor area={area} item={p.id} panel={panel} busy={busy} onCancel={reload} save={load} />}
			</article>)}
		</>}
	</section>;
}

const skillSources: Record<string, string> = { "user-dsh": "本地", "user-agents": "共享", "project-dsh": "项目", bundled: "内置", custom: "预设" };
const presetNames: Record<string, string> = { standard: "标准模式", chat: "对话模式", cordis: "创造模式", minimal: "精简模式", ptc: "PTC" };
type AdminProps = Pick<EditorProps, "panel" | "busy" | "onCancel" | "save">;

function DesktopImport({ panel, busy, onCancel, save }: AdminProps) {
	const uiText = useUiText();
	const [checks, setChecks] = useState<Record<string, boolean>>({});
	const imports = panel.imports ?? [];
	const rows = imports.filter(r => Object.hasOwn(checks, r.token)).map(r => ({ token: r.token, withKey: checks[r.token] === true }));
	return <article className={styles.card} data-testid="dsh-desktop-import">
		<div className={styles.line}><strong>{uiText("从 DSH Desktop 导入")}</strong></div>
		<p className={styles.muted}>{imports.length ? uiText("仅导入勾选项。更新将替换同名提供商的配置和模型列表，未勾选复制密钥时保留本机密钥。DeepSeek API 仅复制密钥。") :
			uiText("没有找到可导入的提供商或预设。请确认本机 DSH Desktop 已保存配置。")}</p>
		{imports.map(row => {
			const selected = Object.hasOwn(checks, row.token);
			const keyRequired = row.id === official && row.kind === "provider";
			return <div key={row.token} className="dsh-import-row">
				<label className={styles.toggle}>
					<input type="checkbox" checked={selected} disabled={busy || !!row.unavailable}
						onChange={e => { const next = { ...checks }; if (e.target.checked) next[row.token] = keyRequired; else delete next[row.token]; setChecks(next); }}/>
					<strong>{row.label}</strong><small>{row.kind === "preset" ? uiText("Agent 预设") : keyRequired ? uiText("仅复制 API 密钥") : uiText("模型提供商")}</small>
					{row.unavailable ? <span>{uiText(row.unavailable)}</span> : row.update && <span>{keyRequired
						? uiText("已配置 · 勾选后替换密钥") : uiText("已配置 · 可更新")}</span>}
				</label>
				{row.details && <p className={styles.muted}>{row.details}</p>}
				{selected && row.keyRef && !keyRequired && <label className={styles.toggle}>
					<input type="checkbox" disabled={busy} checked={checks[row.token]} onChange={e => setChecks({ ...checks, [row.token]: e.target.checked })}/>
					{uiText(row.update ? "替换本机密钥（" : "同时复制已保存的密钥（")}{row.keyRef}）
				</label>}
			</div>;
		})}
		<div className={styles.actions}>
			<button type="button" className={styles.button} disabled={busy} onClick={onCancel}>{uiText("取消")}</button>
			<button type="button" className={styles.primary} disabled={busy || !rows.length || rows.length > 64}
				onClick={() => void save({ action: "import-selected", rows })}>{busy ? uiText("导入中…") : uiText("导入/更新所选（") + rows.length + "）"}</button>
		</div>
	</article>;
}

function LibraryEditor({ area, item, panel, busy, onCancel, save }: AdminProps & { area: "presets" | "skills"; item?: string }) {
	const uiText = useUiText();
	const [confirm, setConfirm] = useState(false);
	const skill = area === "skills";
	const preset = panel.presets.find(p => p.id === item);
	const source = panel.skills.find(s => s.name === item);
	const version = !item ? undefined : skill ? panel.skill?.version : panel.preset?.version;
	return <form className={styles.editor} onSubmit={e => {
		e.preventDefault(); e.stopPropagation();
		const data = new FormData(e.currentTarget);
		const id = item ?? String(data.get("id")).trim();
		const text = String(data.get("text")).trim();
		const label = String(data.get("label")).trim();
		void save(skill ? { action: "skill-save", name: id, description: label, content: text, version }
			: { action: "preset-save", id, name: label, prompt: text, ...(!item ? { base: String(data.get("base")) } : { version }) });
	}}>
		{!item && <label>{uiText("标识符")}<input name="id" required pattern="[a-z][a-z0-9\-]{0,47}" placeholder={skill ? "calculus-review" : "math-tutor"}/></label>}
		{!item && !skill && <label>{uiText("基础预设")}<DshPicker label={uiText("基础预设")} name="base" options={Object.entries(presetNames).map(([value, label]) => ({ value, label: uiText(label) }))} /></label>}
		<label>{skill ? uiText("技能描述") : uiText("名称")}<input name="label" required maxLength={skill ? 640 : 100}
			defaultValue={skill ? source?.description : preset?.name ?? item} /></label>
		<label>{skill ? uiText("技能内容（Markdown）") : uiText("角色指令")}<textarea name="text" rows={7} maxLength={skill ? 8000 : 6000} required
			defaultValue={item ? skill ? panel.skill?.content : panel.preset?.prompt : ""} /></label>
		<div className={styles.actions}>
			{item && version && !preset?.isDefault && <button type="button" disabled={busy} className={styles.danger} onClick={() => {
				if (!confirm) return setConfirm(true);
				void save(skill ? { action: "skill-archive", name: item, version } : { action: "preset-delete", id: item, version });
			}}>{confirm ? uiText("确认") : ""}{skill ? uiText("归档技能") : uiText("删除预设")}</button>}
			<button type="button" disabled={busy} className={styles.button} onClick={onCancel}>{uiText("取消")}</button>
			<button type="submit" disabled={busy} className={styles.primary}>{busy ? uiText("保存中…") : uiText("保存")}</button>
		</div>
	</form>;
}
