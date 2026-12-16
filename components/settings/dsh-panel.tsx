"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Plus, RotateCw } from "lucide-react";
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
	const [failed, setFailed] = useState(false);
	return <button className={styles.button} type="button" onClick={() => {
		setFailed(false);
		void request({ action: "open" }).catch(() => setFailed(true));
	}}>{failed ? "打开失败，重试" : "打开配置文件"}</button>;
}

type EditorProps = {
	row?: DshProviderRow; panel: DshPanel; busy: boolean; onCancel: () => void;
	save: (edit: DshProviderEdit) => Promise<void>;
};

function Editor({ row, panel, busy, onCancel, save }: EditorProps) {
	const [id, setId] = useState(row?.id ?? "custom");
	const item = row ?? panel.rows.find(p => p.id === id);
	const custom = id === "custom" || !!row?.custom;
	const [name, setName] = useState(row?.name ?? "");
	const [route, setRoute] = useState(row?.id ?? "");
	const [api, setApi] = useState(row?.api ?? "openai-completions");
	const [url, setUrl] = useState(row?.baseURL ?? "");
	const [models, setModels] = useState(row?.models?.join("\n") ?? "");
	const [vision, setVision] = useState(row?.vision ?? false);
	const [key, setKey] = useState("");
	const [confirm, setConfirm] = useState(false);
	const oldKey = row?.source === "stored";
	const readonly = item?.source === "environment";
	const submit = () => {
		if (custom) {
			void save({ action: row ? "edit" : "add", provider: route.trim(), name, key, api, baseURL: url.trim(), vision,
				models: models.split(/[,，\n]/).map(m => m.trim()).filter(Boolean), revision: row?.revision ?? panel.revision });
		} else if (item) void save({ action: "save", provider: item.id, revision: item.revision, key });
	};
	return <form className={styles.editor} onSubmit={e => { e.preventDefault(); e.stopPropagation(); submit(); }}>
		{!row && <label>模型提供商<select value={id} onChange={e => { setKey(""); setId(e.target.value); }}>
			<option value="custom">自定义</option>
			{panel.rows.filter(p => !p.active).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
		</select></label>}
		{custom && <>
			<label>名称<input value={name} maxLength={100} placeholder="例如 本机模型" onChange={e => setName(e.target.value)} /></label>
			<label>标识符<input value={route} disabled={!!row} required pattern={"[a-z][a-z0-9_\\-]{0,47}"} placeholder="例如 local-model" onChange={e => setRoute(e.target.value)} /></label>
			<label>API 协议<select value={api} onChange={e => setApi(e.target.value)}>
				<option value="openai-completions">OpenAI Chat Completions</option>
				<option value="openai-responses">OpenAI Responses</option>
				<option value="anthropic-messages">Anthropic Messages</option>
				<option value="google-generative-ai">Google Gemini</option>
			</select></label>
			<label>API 地址<input type="url" required value={url} placeholder="https://example.com/v1" onChange={e => setUrl(e.target.value)} /></label>
			<label>模型 ID（每行一个）<textarea required rows={2} value={models} placeholder="model-id" onChange={e => setModels(e.target.value)} /></label>
			<label className={styles.toggle}><input type="checkbox" checked={vision} onChange={e => setVision(e.target.checked)} />支持图片输入</label>
		</>}
		{readonly ? <p>此提供商使用环境变量中的密钥。修改后请重启应用。</p> : <>
			<label>API 密钥<input type="password" autoComplete="new-password" value={key} maxLength={4096}
				placeholder={oldKey ? "已保存，留空则保留" : custom ? "本地免密服务可留空" : "输入 API 密钥"}
				required={!custom || (oldKey && url !== row?.baseURL)} onChange={e => setKey(e.target.value)} /></label>
			{oldKey && url !== row?.baseURL && custom && <p>更换服务地址后，请输入新地址对应的密钥。</p>}
		</>}
		<div className={styles.actions}>
			{oldKey && row && <button type="button" disabled={busy} className={styles.danger} onClick={() =>
				confirm ? void save({ action: "clear", provider: id, revision: row.revision }) : setConfirm(true)}>{confirm ? "确认清除密钥" : "清除密钥"}</button>}
			<button type="button" className={styles.button} onClick={onCancel} disabled={busy}>{readonly ? "关闭" : "取消"}</button>
			{!readonly && <button type="submit" disabled={busy} className={styles.primary}>{busy ? "保存中…" : "保存"}</button>}
		</div>
	</form>;
}

export function DshSettings({ area = "keys", defaults, onDefault }: {
	area?: Area; defaults?: ModelsSettings; onDefault?: (value: ModelsSettings) => Promise<boolean>;
}) {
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
			setError(edit.action === "list" ? "无法连接 DSH 运行时，请刷新重试。" : "DSH 未能完成操作。请检查设置或刷新后重试。");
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
		{error && <p role="alert" className={styles.error}>{error} <button type="button" onClick={reload}>刷新</button></p>}
		{!panel && !error && <p role="status">正在连接 DSH…</p>}
		{panel && (area === "keys" || area === "presets") && !editing && <>
			{panel.imports ? <DesktopImport panel={panel} busy={busy} save={load} onCancel={() => setPanel({ ...panel, imports: undefined })} />
				: <div className={styles.line}>
					{area === "keys" && !!onDefault && !!catalog?.models.length && <label className="dsh-primary-model" title="用于新课程和 DSH 新会话。不会切换正在使用的模型。">
						主模型
						<select aria-label="默认主模型" data-testid="dsh-default-model" disabled={busy || savingPrimary}
							value={primary ? JSON.stringify([primary.provider, primary.id]) : ""} onChange={e => void choose(e.target.value)}>
							{!primary && <option disabled value="">{current ? "原模型不可用，请重新选择" : "选择主模型"}</option>}
							{catalog.models.map(m => { const key = JSON.stringify([m.provider, m.id]);
								return <option key={key} value={key}>{m.name || m.id} · {m.provider}</option>; })}
						</select>
					</label>}
					{panel.importResult && <span role="status" className={styles.muted}>已导入 {panel.importResult.added} 项 · 复制 {panel.importResult.keys} 个密钥 · 跳过 {panel.importResult.skipped} 项</span>}
					<div className={styles.actions}><button type="button" className={styles.button} disabled={busy}
						onClick={() => void load({ action: "import-preview" })}><Download size={15} className="mr-2 inline" />从本机 DSH 导入</button></div>
				</div>}
		</>}
		{panel && area === "keys" && <>
			{rows.map(row => {
				const models = catalog?.models.filter(m => m.provider === row.id) ?? [];
				const connected = models.length > 0;
				return <article className={styles.card} key={row.id}>
					<div className={styles.line}>
						<strong>{row.name}</strong>{row.custom && <small>自定义</small>}
						{connected && <span className={styles.dot} aria-label="已有可选模型" title={models.map(m => m.id).join("、")} />}
						<div className={styles.actions}>
							{removing === row.id ? <>
								<button type="button" className={styles.button} onClick={cancel}>取消</button>
								<button type="button" className={styles.danger} disabled={busy} onClick={() => void load({ action: "remove", provider: row.id, revision: row.revision })}>确认删除</button>
							</> : row.source !== "account" && <>
								<button type="button" className={styles.button} disabled={busy} onClick={() => { cancel(); setEditing(editing === row.id ? "" : row.id); }}>{editing === row.id ? "收起" : "编辑"}</button>
								{row.id !== official && <button type="button" className={styles.danger} disabled={busy} onClick={() => { cancel(); setRemoving(row.id); }}>删除</button>}
							</>}
						</div>
					</div>
					{editing === row.id && <>
						{connected && <p className={styles.muted}>可用模型 · {models.map(m => m.id).join("、")}</p>}
						<Editor row={row} panel={panel} busy={busy} onCancel={cancel} save={load} />
					</>}
				</article>;
			})}
			{editing === "+" ? <article className={styles.card}><Editor panel={panel} busy={busy} onCancel={cancel} save={load} /></article>
				: <button type="button" className={styles.add} disabled={busy} onClick={() => { cancel(); setEditing("+"); }}><Plus size={17}/>添加模型提供商</button>}
			{!editing && <button type="button" className={styles.refresh} disabled={busy} onClick={reload}><RotateCw size={13}/>刷新模型列表</button>}
		</>}
		{panel && area === "account" && account && <article className={styles.card}>
			<div className={styles.line}><strong>DeepSeek 账号</strong><span className={styles.muted}>{account.signedIn ? "已登录" : "未登录"}</span></div>
			{account.balance && <p>可用余额　{account.balance}</p>}
			{["failed", "expired"].includes(account.phase ?? "") && <p role="alert">登录失败或已过期，请重试。</p>}
			<div className={styles.actions}>{account.signedIn ? <>
				<button type="button" className={styles.button} disabled={busy} onClick={() => void load({ action: "balance" })}>查询余额</button>
				<button type="button" className={styles.danger} disabled={busy} onClick={() => removing ? void load({ action: "signout" }) : setRemoving("account")}>{removing ? "确认退出" : "退出登录"}</button>
			</> : waiting ? <>
				{account.url ? <a href={account.url} className={styles.button} target="_blank" rel="noreferrer">在浏览器中登录</a> : "等待登录…"}
				<button type="button" className={styles.button} onClick={() => void load({ action: "cancel" })}>取消</button>
			</> : <button type="button" disabled={busy} className={styles.primary} onClick={() => void load({ action: "signin" })}>登录 DeepSeek</button>}</div>
		</article>}
		{panel && area === "skills" && <>
			<div className={styles.line}><strong>可用技能</strong><div className={styles.actions}>
				<button type="button" disabled={busy} className={styles.button} onClick={reload}>刷新</button>
				<button type="button" disabled={busy} className={styles.button} onClick={() => { cancel(); setEditing("+"); }}>添加技能</button>
			</div></div>
			{editing === "+" && <LibraryEditor area={area} panel={panel} busy={busy} onCancel={cancel} save={load} />}
			{panel.skills.map(s => <article key={s.name} className={styles.card}>
				<div className={styles.line}><strong>{s.name}</strong><small>{skillSources[s.source] ?? s.source}</small>
					<div className={styles.actions}><button type="button" disabled={busy} className={styles.button}
						onClick={() => panel.skill?.name === s.name ? reload() : void load({ action: "skill-view", name: s.name })}>
						{panel.skill?.name === s.name ? "收起" : "查看"}</button></div></div>
				{s.description && <p className={styles.muted}>{s.description}</p>}
				{!editing && panel.skill?.name === s.name && (s.editable && panel.skill.version
					? <LibraryEditor area={area} item={s.name} panel={panel} busy={busy} onCancel={reload} save={load} />
					: <pre className="dsh-document">{panel.skill.content}</pre>)}
			</article>)}
		</>}
		{panel && area === "presets" && <>
			<div className={styles.line}>
				<p className={styles.muted}>默认预设用于新建的 DSH 原生对话。课堂随教学模式选择工具和分工。</p>
				<div className={styles.actions}>
					<button type="button" className={styles.button} onClick={() => {
						if (workspace) workspace.openNative();
						else setError("请在学习版中打开 DSH 工作区。");
					}}>打开 DSH 工作区</button>
				</div>
			</div>
			{editing === "+" ? <LibraryEditor area={area} panel={panel} busy={busy} onCancel={cancel} save={load} />
				: <button type="button" className={styles.add} disabled={busy} onClick={() => { cancel(); setEditing("+"); }}><Plus size={17}/>添加 Agent 预设</button>}
			{panel.presets.map(p => <article className={styles.card} key={p.id}>
				<div className={styles.line}><strong>{p.name || presetNames[p.id] || p.id}</strong>{p.isDefault && <small>默认</small>}
					{p.editable && <small>自定义</small>}
					<div className={styles.actions}>
						{!p.isDefault && <button type="button" disabled={busy} className={styles.button}
							onClick={() => void load({ action: "preset-default", id: p.id })}>设为默认</button>}
						{p.editable && <button type="button" disabled={busy} className={styles.button}
							onClick={() => void load({ action: "preset-view", id: p.id })}>编辑</button>}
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
	const [checks, setChecks] = useState<Record<string, boolean>>({});
	const imports = panel.imports ?? [];
	const rows = imports.filter(r => Object.hasOwn(checks, r.token)).map(r => ({ token: r.token, withKey: checks[r.token] === true }));
	return <article className={styles.card} data-testid="dsh-desktop-import">
		<div className={styles.line}><strong>从 DSH Desktop 导入</strong></div>
		<p className={styles.muted}>{imports.length ? "选中的配置将保存为独立副本。只勾选你信任的服务地址，密钥需单独选择。已有配置会保留。" :
			"没有找到可导入的提供商或预设。请确认本机 DSH Desktop 已保存配置。"}</p>
		{imports.map(row => {
			const selected = Object.hasOwn(checks, row.token);
			const keyRequired = row.id === official && row.kind === "provider";
			return <div key={row.token} className="dsh-import-row">
				<label className={styles.toggle}>
					<input type="checkbox" checked={selected} disabled={busy || !!row.unavailable}
						onChange={e => { const next = { ...checks }; if (e.target.checked) next[row.token] = keyRequired; else delete next[row.token]; setChecks(next); }}/>
					<strong>{row.label}</strong><small>{row.kind === "preset" ? "Agent 预设" : keyRequired ? "仅复制 API 密钥" : "模型提供商"}</small>
					{row.unavailable && <span>{row.unavailable}</span>}
				</label>
				{row.details && <p className={styles.muted}>{row.details}</p>}
				{selected && row.keyRef && !keyRequired && <label className={styles.toggle}>
					<input type="checkbox" disabled={busy} checked={checks[row.token]} onChange={e => setChecks({ ...checks, [row.token]: e.target.checked })}/>
					同时复制已保存的密钥（{row.keyRef}）
				</label>}
			</div>;
		})}
		<div className={styles.actions}>
			<button type="button" className={styles.button} disabled={busy} onClick={onCancel}>取消</button>
			<button type="button" className={styles.primary} disabled={busy || !rows.length || rows.length > 64}
				onClick={() => void save({ action: "import-selected", rows })}>{busy ? "导入中…" : "导入所选（" + rows.length + "）"}</button>
		</div>
	</article>;
}

function LibraryEditor({ area, item, panel, busy, onCancel, save }: AdminProps & { area: "presets" | "skills"; item?: string }) {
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
		{!item && <label>标识符<input name="id" required pattern="[a-z][a-z0-9\-]{0,47}" placeholder={skill ? "calculus-review" : "math-tutor"}/></label>}
		{!item && !skill && <label>基础预设<select name="base">{Object.entries(presetNames).map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>}
		<label>{skill ? "技能描述" : "名称"}<input name="label" required maxLength={skill ? 640 : 100}
			defaultValue={skill ? source?.description : preset?.name ?? item} /></label>
		<label>{skill ? "技能内容（Markdown）" : "角色指令"}<textarea name="text" rows={7} maxLength={skill ? 8000 : 6000} required
			defaultValue={item ? skill ? panel.skill?.content : panel.preset?.prompt : ""} /></label>
		<div className={styles.actions}>
			{item && version && !preset?.isDefault && <button type="button" disabled={busy} className={styles.danger} onClick={() => {
				if (!confirm) return setConfirm(true);
				void save(skill ? { action: "skill-archive", name: item, version } : { action: "preset-delete", id: item, version });
			}}>{confirm ? "确认" : ""}{skill ? "归档技能" : "删除预设"}</button>}
			<button type="button" disabled={busy} className={styles.button} onClick={onCancel}>取消</button>
			<button type="submit" disabled={busy} className={styles.primary}>{busy ? "保存中…" : "保存"}</button>
		</div>
	</form>;
}
