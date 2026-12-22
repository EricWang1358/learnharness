"use client";
import { DshPicker } from "./picker";
import { useUiText } from "../ui-language";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useOptionalInteractionLayers } from "../interaction-layers";
import { FolderOpen, FolderPlus, ShieldCheck } from "lucide-react";
import { CONFIDENCE_STOPS, DEFAULT_CONFIDENCE_INDEX, workspaceNotePath, type AssistantModel, type FolderPreview, type LearningSpace } from "@/src/core";
import { ConfidenceControl, confidenceForKey } from "../confidence-rail";
import { AccessControl, ModeChoice } from "./course-controls";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";
import { Hint } from "@/components/ui/hint";

import { SubagentSettings, type AssistantCatalog as Models } from "./subagent-settings";
const roles = [["assistant","默认助教"], ["notes","笔记助教"], ["handout","讲义助教"], ["work","其他交付"]] as const;
const selected = (m?: AssistantModel) => m ? JSON.stringify([m.provider, m.model]) : "";
function SyncFolders({ space }: { space: string }) {
	const w = useWorkspace()!;
	const uiText = useUiText();
	const [rows, setRows] = useState<FolderPreview[]>();
	const [error, fail] = useState("");
	const [busy, setBusy] = useState(false);
	const refresh = async (row?: FolderPreview) => {
		if (busy) return;
		fail(""); setBusy(true);
		try {
			if (row?.revision) await w.act({ action: "sync-folder", course: row.course, revision: row.revision }, uiText("已同步目录名"));
			setRows(await workspaceRequest<FolderPreview[]>({ action: "preview-folders", space }));
		} catch (e) { fail(errorText(e)); }
		finally { setBusy(false); }
	};
	return <div className="ds-sync-folders" aria-busy={busy}>
		<div className="ds-row">
			<button type="button" className="ds-button" data-testid="dsh-preview-folders" aria-expanded={!!rows}
				disabled={busy} onClick={() => rows ? setRows(undefined) : void refresh()}>{rows ? uiText("收起预览") : uiText("同步目录名")}</button>
			<small>{uiText("改课名后会同步笔记目录。旧课可先预览，再逐个确认。")}</small>
		</div>
		{error && <p role="alert" className="ds-error">{error}</p>}
		{rows && (!rows.length ? <p role="status">{uiText("当前工作区没有待同步的目录。")}</p> : <>
			<p>{uiText("整个目录会一起改名，外部链接可能失效。文件内容保持不变。")}</p>
			{rows.map(row => <div className="ds-sync-row" key={row.course} data-testid="dsh-folder-change">
				<div><small>{row.from}</small><p>→ {row.to}</p>{row.blocked && <small>{uiText(row.blocked)}</small>}</div>
				{row.revision && <button type="button" className="ds-button" data-testid="dsh-sync-folder"
					aria-label={uiText("确认改名") + " · " + row.to} disabled={busy} onClick={() => void refresh(row)}>{uiText("确认改名")}</button>}
			</div>)}
		</>)}
	</div>;
}
function OutputDirectory({ space }: { space: LearningSpace }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const [draft, edit] = useState<string>();
	const output = draft ?? space.output;
	const current = w.current && w.state?.courses[w.current];
	const course = current && current.spaceId === space.id ? current : undefined;
	const preview = workspaceNotePath({ ...space, output }, course ?? { mode: "learn", permission: "read-only", notes: false });
	// A save refresh may acknowledge an older edit. Clear only the draft
	// already represented by the saved directory (the API normalizes slashes).
	useEffect(() => {
		edit(value => value?.trim().replaceAll("\\", "/") === space.output ? undefined : value);
	}, [space.output]);
	return <div className="ds-group" data-testid="dsh-note-location">
		<div className="ds-row"><strong>{uiText("笔记与讲义位置")}</strong><Hint label={uiText("打开工作区")} side="top"><button className="ds-icon" aria-label={uiText("打开工作区")} onClick={() => w.openFolder(space.id)}><FolderOpen size={17} /></button></Hint></div>
		<p>{space.root}</p>
		<div className="ds-row"><input aria-label={uiText("工作区笔记目录")} value={output} onChange={e => edit(e.target.value)} placeholder="DSHLearn" />
			<button className="ds-button" onClick={() => edit("DSHLearn")}>{uiText("恢复默认")}</button>
			<button className="ds-button primary" disabled={!output.trim() || output === space.output} onClick={() => void w.act({ action: "output", space: space.id, output: output.trim() }, uiText("新任务将使用新目录，已有文件保留在原处"))}>{uiText("保存")}</button>
		</div>
		<p data-testid="dsh-note-path">{preview}</p>
		<div className="ds-row"><button className="ds-button" onClick={() => w.openFolder(space.id, space.output + (course?.folder ? "/" + course.folder : ""))}><FolderOpen size={15} />{uiText("打开笔记目录")}</button>
			<small>{uiText("首次写入时创建，改路径不移动已有文件。")}</small></div>
		{output === space.output && <SyncFolders key={space.output} space={space.id} />}
	</div>;
}
function DefaultConfidence({ saved }: { saved?: number }) {
	const { act } = useWorkspace()!;
	const uiText = useUiText();
	const [preview, display] = useState<number>();
	const value = preview ?? (saved !== undefined && CONFIDENCE_STOPS.includes(saved) ? saved : CONFIDENCE_STOPS[DEFAULT_CONFIDENCE_INDEX]!);
	const pending = useRef<number | undefined>(undefined);
	const saving = useRef(false);
	// While dragging, paint immediately and serialize writes. A slow refresh of
	// an intermediate stop cannot undo the final selection.
	const change = async (number: number) => {
		if (number === value) return;
		display(number);
		pending.current = number;
		if (saving.current) return;
		saving.current = true;
		try {
			while (pending.current !== undefined) {
				const defaultConfidence = pending.current;
				pending.current = undefined;
				await act({ action: "flavor", defaultConfidence });
			}
		} finally { saving.current = false; display(undefined); }
	};
	return <section className="ds-group" data-testid="dsh-default-confidence">
		<ConfidenceControl label={uiText("默认把握度")} value={value} onChange={n => void change(n)}
			onKeyDown={event => {
				if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
				const next = confidenceForKey(value, event.key);
				if (next === undefined) return;
				event.preventDefault();
				event.stopPropagation();
				void change(next);
			}} />
		<p>{uiText("新选择题会从这个数值开始，答题时仍可单独调整。")}</p>
	</section>;
}

type AssistantModelRead =
	| { kind: "loading"; retry?: boolean }
	| { kind: "error"; message: string }
	| { kind: "ready"; models: Models; retry?: boolean };

export function FlavorSettings() {
	const uiText = useUiText();
	const w = useWorkspace();
	const layers = useOptionalInteractionLayers();
	const [spaceId, select] = useState<string>();
	const [catalog, setCatalog] = useState<AssistantModelRead>({ kind: "loading" });
	const ownsWorkspace = !!w;
	const attempt = useRef(0), retryInFlight = useRef(false);
	const section = useRef<HTMLElement>(null), retryButton = useRef<HTMLButtonElement>(null);
	const restoreFrom = useRef<HTMLButtonElement>(null);
	const statusId = useId();

	const readModels = useCallback((retry = false) => {
		const request = ++attempt.current;
		void workspaceRequest<Models>({ action: "models" }).then(models => {
			if (request !== attempt.current) return;
			retryInFlight.current = false;
			const origin = retryButton.current;
			restoreFrom.current = retry && origin === document.activeElement ? origin : null;
			setCatalog({ kind: "ready", models, retry });
		}, error => {
			if (request !== attempt.current) return;
			retryInFlight.current = false;
			setCatalog({ kind: "error", message: errorText(error) });
		});
	}, []);
	useEffect(() => {
		if (!ownsWorkspace) return;
		readModels();
		return () => {
			attempt.current++;
			retryInFlight.current = false;
			restoreFrom.current = null;
		};
	}, [ownsWorkspace, readModels]);
	const retryModels = () => {
		if (catalog.kind !== "error" || retryInFlight.current) return;
		retryInFlight.current = true;
		setCatalog({ kind: "loading", retry: true });
		readModels(true);
	};
	useLayoutEffect(() => {
		if (catalog.kind !== "ready" || !restoreFrom.current) return;
		const origin = restoreFrom.current;
		restoreFrom.current = null;
		const focused = document.activeElement;
		if (focused && focused !== origin && focused !== document.body) return;
		const target = section.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]:not([disabled])') ?? null;
		if (target && (!layers || layers.isElementEligible(target))) target.focus({ preventScroll: true });
	}, [catalog, layers]);
	const models = catalog.kind === "ready" ? catalog.models : undefined;
	const updateModels = (models: Models) => setCatalog(current => current.kind === "ready" ? { ...current, models } : current);
	if (!w?.state) return <p>{uiText("正在读取 DSH 设置…")}</p>;
	const { state } = w;
	const { flavor } = state;
	const space = state.spaces.find(s => s.id === (spaceId ?? (w.current && state.courses[w.current]?.spaceId) ?? state.active)) ?? w.space ?? state.spaces[0];
	return <div className="ds ds-flavor" data-testid="dsh-flavor">
		<section className="ds-group" data-testid="dsh-default-mode">
			<strong>{uiText("新课默认模式")}</strong>
			<ModeChoice value={flavor.mode} onChange={mode => void w.act({ action: "flavor", mode })} />
			<p>{uiText("纯净带学由主讲教学，助教制作文件。创造模式以完成作品为主。智能模式按每轮意图分工。已开课程保留上次手选的模式。")}</p>
		</section>
		<DefaultConfidence saved={flavor.defaultConfidence} />
		<section className="ds-group">
			<label className="ds-check"><input type="checkbox" data-testid="dsh-auto-notes" checked={flavor.autoNotes} onChange={e => void w.act({ action: "flavor", autoNotes: e.target.checked })} />{uiText("新课自动整理笔记")}</label>
			<p>{uiText("授课在开课、摸底结束、答错、选「我还不会」或结课时更新。练习和错题复测只在借助提示完成、未解决或整组结束时更新。其他作答和讲解随下次更新补上。")} {uiText("助教增量更新同一份笔记，模型调用可能计费。")}</p>
			<div className="ds-row"><DshPicker label={uiText("笔记所在工作区")} disabled={!space} value={space?.id ?? ""} onChange={select} options={[
				...(!space ? [{ value: "", label: uiText("尚未选择工作区") }] : []),
				...state.spaces.map(s => ({ value: s.id, label: s.name + " · " + s.root })),
			]} />
			<button className="ds-button" onClick={() => void w.pick().then(id => { if (id) select(id); })}><FolderPlus size={16} />{uiText("选择文件夹")}</button></div>
			{space && <OutputDirectory key={space.id} space={space} />}
		</section>
		<section className="ds-group" ref={section}>
			<strong>{uiText("助教模型")}</strong>
			<p>{uiText("默认采用 DSH 允许的子代理模型。未指定时沿用本课主模型。")}</p>
			<p id={statusId} role="status" aria-atomic="true" data-testid="dsh-model-catalog-status"
				className={catalog.kind === "error" ? "ds-error" : catalog.kind === "ready" && !catalog.retry ? "sr-only" : undefined}>
				{catalog.kind === "loading" ? uiText("正在读取助教模型…")
					: catalog.kind === "error" ? uiText("无法读取助教模型，请重试。") + " " + catalog.message
					: catalog.retry ? uiText("助教模型已加载。") : null}
			</p>
			{(catalog.kind === "error" || (catalog.kind === "loading" && catalog.retry)) &&
				<button ref={retryButton} type="button" className="ds-button self-start aria-disabled:opacity-50"
					data-testid="dsh-model-catalog-retry" aria-label={uiText("重试加载助教模型")}
					aria-describedby={statusId} aria-disabled={catalog.kind === "loading" || undefined}
					onClick={retryModels}>{uiText("重试")}</button>}
			{roles.map(([role,label]) => {
				const active = role === "assistant" ? flavor.assistant : flavor.roles?.[role];
				return <label className="ds-row" key={role}><span>{uiText(label)}</span>
					<DshPicker value={selected(active)} disabled={!models} label={uiText(label)} onChange={id => {
						const value = models?.models.find(m => selected(m) === id);
						void w.act({ action: "flavor", role, model: value ? { provider: value.provider, model: value.model } : null });
					}} options={[
						{ value: "", label: role === "assistant" ? uiText("跟随 DSH") + (models?.defaultModel ? " · " + models.defaultModel.model : "") : uiText("跟随默认助教") },
						...(active && !models?.models.some(m => selected(m) === selected(active)) ? [{ value: selected(active), disabled: true, label: active.model + uiText("（当前不可用）") }] : []),
						...(models?.models ?? []).map(m => ({ value: selected(m), label: (m.name || m.model) + " · " + m.provider })),
					]} /></label>;
			})}
		</section>
		{models && <SubagentSettings value={models} update={updateModels} />}
	</div>;
}
export function PermissionSetting() {
	const uiText = useUiText();
	const w = useWorkspace();
	const option = w?.state?.defaultPermissions?.find(o => o.value === w.state?.defaultPermission);
	return <section className="ds ds-group ds-security" data-testid="dsh-default-permission">
		<div className="ds-row"><strong className="dsh-setting-label"><ShieldCheck size={17} aria-hidden />{uiText("新会话默认权限")}</strong><AccessControl global /></div>
		<p>{uiText("仅对新会话生效。可在输入框旁更改本课权限，已派发的任务保留原权限。")}</p>
		{option && <small>{uiText("沙箱")} {option.sandbox} {uiText("· 审批")} {option.approval}</small>}
	</section>;
}
