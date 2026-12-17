"use client";
import { DshPicker } from "./picker";
import { useUiText } from "../ui-language";
import { useEffect, useState } from "react";
import { FolderOpen, FolderPlus, ShieldCheck } from "lucide-react";
import { workspaceNotePath, type AssistantModel, type LearningSpace } from "@/src/core";
import { AccessControl, ModeChoice } from "./course-controls";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";

import { SubagentSettings, type AssistantCatalog as Models } from "./subagent-settings";
const roles = [["assistant","默认助教"], ["notes","笔记助教"], ["handout","讲义助教"], ["work","其他交付"]] as const;
const selected = (m?: AssistantModel) => m ? JSON.stringify([m.provider, m.model]) : "";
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
	</div>;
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
		<section className="ds-group">
			<label className="ds-check"><input type="checkbox" data-testid="dsh-auto-notes" checked={flavor.autoNotes} onChange={e => void w.act({ action: "flavor", autoNotes: e.target.checked })} />{uiText("新课自动整理笔记")}</label>
			<p>{uiText("默认等你提出要求再开始。开启后，助教在后台增量更新同一份 Markdown。讲义和其他作品仍需单独派发。模型调用可能计费。")}</p>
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
