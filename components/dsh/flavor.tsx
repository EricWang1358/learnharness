"use client";
import { DshPicker } from "./picker";
import { useUiText } from "../ui-language";
import { useEffect, useRef, useState } from "react";
import { FolderOpen, FolderPlus, ShieldCheck } from "lucide-react";
import { CONFIDENCE_STOPS, DEFAULT_CONFIDENCE_INDEX, workspaceNotePath, type AssistantModel, type FolderPreview, type LearningSpace } from "@/src/core";
import { ConfidenceControl, confidenceForKey } from "../confidence-rail";
import { AccessControl, ModeChoice } from "./course-controls";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";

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
	const [output, edit] = useState(space.output);
	const current = w.current && w.state?.courses[w.current];
	const course = current && current.spaceId === space.id ? current : undefined;
	const preview = workspaceNotePath({ ...space, output }, course ?? { mode: "learn", permission: "read-only", notes: false });
	useEffect(() => { edit(space.output); }, [space.output]);
	return <div className="ds-group">
		<div className="ds-row"><strong>{uiText("笔记与讲义位置")}</strong><button className="ds-icon" title={uiText("打开工作区")} onClick={() => w.openFolder(space.id)}><FolderOpen size={17} /></button></div>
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

export function FlavorSettings() {
	const uiText = useUiText();
	const w = useWorkspace();
	const [spaceId, select] = useState<string>();
	const [models, set] = useState<Models>();
	const [error, fail] = useState("");
	useEffect(() => {
		if (!w) return;
		let live = true;
		void workspaceRequest<Models>({ action: "models" }).then(r => { if (live) set(r); }).catch(e => { if (live) fail(errorText(e)); });
		return () => { live = false; };
	}, []);
	if (!w?.state) return <p>{uiText("正在读取 DSH 设置…")}</p>;
	const { state } = w;
	const { flavor } = state;
	const space = state.spaces.find(s => s.id === (spaceId ?? (w.current && state.courses[w.current]?.spaceId) ?? state.active)) ?? w.space ?? state.spaces[0];
	return <div className="ds ds-flavor" data-testid="dsh-flavor">
		<section className="ds-group">
			<strong>{uiText("新课默认模式")}</strong>
			<ModeChoice value={flavor.mode} onChange={mode => void w.act({ action: "flavor", mode })} />
			<p>{uiText("纯净带学由主讲教学，助教制作文件。创造模式以完成作品为主。智能模式按每轮意图分工。已开课程保留上次手选的模式。")}</p>
		</section>
		<DefaultConfidence saved={flavor.defaultConfidence} />
		<section className="ds-group">
			<label className="ds-check"><input type="checkbox" data-testid="dsh-auto-notes" checked={flavor.autoNotes} onChange={e => void w.act({ action: "flavor", autoNotes: e.target.checked })} />{uiText("新课自动整理笔记")}</label>
			<p>{uiText("开课、摸底结束、答错、选「我还不会」或结课时更新。答对的题和讲解会一起补上。")} {uiText("助教增量更新同一份笔记，模型调用可能计费。")}</p>
			<div className="ds-row"><DshPicker label={uiText("笔记所在工作区")} disabled={!space} value={space?.id ?? ""} onChange={select} options={[
				...(!space ? [{ value: "", label: uiText("尚未选择工作区") }] : []),
				...state.spaces.map(s => ({ value: s.id, label: s.name + " · " + s.root })),
			]} />
			<button className="ds-button" onClick={() => void w.pick().then(id => { if (id) select(id); })}><FolderPlus size={16} />{uiText("选择文件夹")}</button></div>
			{space && <OutputDirectory key={space.id} space={space} />}
		</section>
		<section className="ds-group">
			<strong>{uiText("助教模型")}</strong>
			<p>{uiText("默认采用 DSH 允许的子代理模型。未指定时沿用本课主模型。")}</p>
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
			{error && <p className="ds-error">{error}</p>}
		</section>
		{models && <SubagentSettings value={models} update={set} />}
	</div>;
}
export function PermissionSetting() {
	const uiText = useUiText();
	const w = useWorkspace();
	const option = w?.state?.defaultPermissions?.find(o => o.value === w.state?.defaultPermission);
	return <section className="ds ds-group ds-security">
		<div className="ds-row"><strong className="dsh-setting-label"><ShieldCheck size={17} aria-hidden />{uiText("新会话默认权限")}</strong><AccessControl global /></div>
		<p>{uiText("仅对新会话生效。可在输入框旁更改本课权限，已派发的任务保留原权限。")}</p>
		{option && <small>{uiText("沙箱")} {option.sandbox} {uiText("· 审批")} {option.approval}</small>}
	</section>;
}
