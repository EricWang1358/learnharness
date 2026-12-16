"use client";
import { useState } from "react";
import { Bot, Check, ChevronDown, Columns2, FileText, Folder, FolderOpen, GraduationCap, LockKeyhole, Network, Shield, Sparkles, Waypoints, WandSparkles, Workflow } from "lucide-react";
import { ACCESS_NAMES, MODE_NAMES, isAccess, type AccessLevel, type DshMode, type WorkspaceApproval } from "@/src/core";
import { askAccess, useWorkspace } from "./workspace";

const modes = ["create", "learn", "smart"] as const;
const glyphs = { learn: GraduationCap, create: WandSparkles, smart: Sparkles };
const descriptions = {
	create: "主代理直接制作、修改文件，按需讲解和出题。",
	learn: "主讲带你理解和练习。需要写文件或制作作品时，交给后台助教。",
	smart: "逐轮判断分工。顺便做的事交给助教，暂停上课时由主代理接手。",
};
export function ModeChoice({ value, onChange }: { value: DshMode; onChange: (v: DshMode) => void }) {
	return <div className="ds-segment" role="group" aria-label="会话模式">{modes.map(mode => {
		const Icon = glyphs[mode];
		return <button key={mode} type="button" data-testid={"dsh-mode-" + mode} title={descriptions[mode]} aria-pressed={mode === value}
			onClick={() => { if (mode !== value) onChange(mode); }}><Icon size={15} />{MODE_NAMES[mode]}</button>;
	})}</div>;
}

export function DraftIntro({ practice }: { practice: boolean }) {
	const w = useWorkspace();
	const mode = w?.draft.mode ?? w?.state?.flavor.mode ?? "learn";
	const Icon = glyphs[mode];
	return <div className="ds ds-intro">
		<Icon size={30} strokeWidth={1.6} />
		<h2>{practice ? "开始一组练习" : mode === "create" ? "今天想做点什么？" : mode === "smart" ? "想学什么，或一起做点什么？" : "今天想学什么？"}</h2>
		<p>{practice ? "可以从图谱挑选知识点，也可以直接发来一道题。" : descriptions[mode]}</p>
		{w?.state && !w.space && <button className="ds-button" onClick={() => void w.pick()}><FolderOpen size={16} />选择工作区</button>}
	</div>;
}
export function AccessControl({ course, global = false }: { course?: string; global?: boolean }) {
	const w = useWorkspace();
	const [pending, setPending] = useState(false);
	if (!w?.state) return null;
	const state = w.state;
	const level = (global ? undefined : course ? state.courses[course]?.permission : w.draft.permission) ?? state.defaultPermission;
	const choices = global ? state.defaultPermissions : state.permissions;
	const selected = choices.find(c => c.value === level);
	const change = async (v: string) => {
		if (!isAccess(v) || v === level || !askAccess(v)) return;
		const confirmed = v === "danger-full-access";
		if (!course && !global) { w.setDraft({ ...w.draft, permission: v, confirmed }); return; }
		setPending(true);
		await w.act({ action: global ? "default-permission" : "course", course, permission: v, confirmed },
			global ? "新课默认权限已更新" : "本课权限已更新，已派发的任务保留派发时权限");
		setPending(false);
	};
	return <label className="ds ds-access" data-level={level} title={selected ? [ACCESS_NAMES[level], selected.description, "沙箱 " + selected.sandbox, "审批 " + selected.approval].filter(Boolean).join(" · ") : ACCESS_NAMES[level]}>
		{level === "read-only" ? <LockKeyhole size={14} /> : <Shield size={14} />}
		<span>{ACCESS_NAMES[level]}</span><ChevronDown size={12} />
		<select aria-label={global ? "全局默认权限" : "本课权限"} data-testid={global ? "dsh-default-access" : "dsh-access"} disabled={pending} value={level} onChange={e => void change(e.target.value)}>
			{choices.filter(o => isAccess(o.value)).map(o => <option key={o.value} value={o.value}>{ACCESS_NAMES[o.value as AccessLevel]}</option>)}
		</select>
	</label>;
}
export function CourseActions({ course }: { course?: string }) {
	const w = useWorkspace();
	if (!w) return null;
	return <div className="ds ds-actions"><AccessControl course={course} />{course && <button type="button" title="交给助教，不打断当前进度"
		data-testid="dsh-ask-assistant" aria-label="派发助教任务" onClick={() => w.show({ tab: "tasks", course, focus: true })}><Bot size={17} /></button>}</div>;
}

export function Approval({ approval }: { approval: WorkspaceApproval }) {
	const w = useWorkspace();
	const [pending, setPending] = useState(false);
	const answer = async (allow: boolean) => {
		setPending(true);
		await w?.act({ action: "approval", allow, requestId: approval.requestId, session: approval.sessionId });
		setPending(false);
	};
	return <div className="ds ds-approval" data-testid="dsh-approval">
		<div><b><Shield size={15} />{approval.task ? "助教" : "主代理"}请求使用 {approval.tool}</b>
			<pre>{approval.reason}</pre></div>
		<div className="ds-row"><button className="ds-button" disabled={pending} onClick={() => void answer(false)}>拒绝</button>
			<button className="ds-button primary" disabled={pending} onClick={() => void answer(true)}>仅允许这次</button></div>
	</div>;
}

export function CourseToolbar({ course, practice = false, parked = false }: { course?: string; practice?: boolean; parked?: boolean }) {
	const w = useWorkspace();
	if (!w) return null;
	const state = w.state;
	const prefs = course ? state?.courses[course] : undefined;
	const mode = course ? prefs?.mode ?? "learn" : w.draft.mode ?? state?.flavor.mode ?? "learn";
	const space = course ? state?.spaces.find(s => s.id === prefs?.spaceId) : w.space;
	const change = (v: DshMode) => {
		if (!course) { w.setDraft({ ...w.draft, mode: v }); return; }
		void w.act({ action: "course", course, mode: v }).then(result => {
			if (result && v === "create" && parked) w.show({ tab: "create", course, focus: true });
			if (result && v === "learn" && w.panel?.tab === "create") w.show();
		});
	};
	const tasks = state?.tasks.filter(t => t.course === course) ?? [];
	const waiting = tasks.filter(t => !["completed", "cancelled"].includes(t.status)).length;
	const latest = tasks.find(t => t.file && t.status === "completed");
	const traces = (course && state?.traces[course]) || [];
	const working = traces.filter(t => t.phase !== "end");
	const main = state?.approvals.filter(a => !a.task && a.sessionId === course);
	return <>
		<div className={"ds ds-toolbar lh-no-drag" + (!course ? " draft" : "")} data-testid="dsh-toolbar">
			<button type="button" className="ds-crumb" data-testid="dsh-course-space" title={space?.root ?? "选择本机文件夹"}
				onClick={() => space ? w.openFolder(space.id) : course ? w.manage(course) : void w.pick()}>
				<Folder size={16} /><span>{space?.name ?? (course ? "归入工作区" : "选择工作区")}</span>
			</button>
			<ModeChoice value={mode} onChange={change} />
			{mode === "smart" && course && <label className="ds-lane" title="可以为下一轮指定分工，之后继续自动判断">
				<span>{prefs?.nextLane ? "下轮" : prefs?.lastLane ? "本轮" : "自动"}{!prefs?.nextLane && prefs?.lastAssistant ? " · 后台助教" : (prefs?.nextLane ?? prefs?.lastLane) === "create" ? " · 主代理创造" : " · 主讲带学"}</span><ChevronDown size={12} />
				<select aria-label="纠正下一轮分工" value={prefs?.nextLane ?? ""} onChange={e => {
					const v = e.target.value;
					void w.act({ action: "course", course, nextLane: v || null }).then(r => {
						if (r && parked && v === "create") w.show({ tab: "create", course, focus: true });
					});
				}}><option value="">自动判断</option><option value="learn">下轮由主讲带学</option><option value="create">下轮由主代理创造</option></select>
			</label>}
			<div className="ds-row ds-right">
				{course && <>
					{parked && mode !== "learn" && <button className="ds-tool" data-testid="dsh-park" title="保留原题和草稿，另开本课工作栏" onClick={() => w.show({ tab: "create", course, focus: true })}><Columns2 size={16} /><span>临时工作</span></button>}
					{latest?.file && <button className="ds-tool ds-completed" title={"打开 " + latest.file} data-testid="dsh-result"
						onClick={() => w.show({ tab: "files", course, path: latest.file })}><FileText size={16} /><span>{latest.kind === "notes" ? "笔记" : "成果"}</span></button>}
					<button className="ds-tool" data-testid="dsh-tools" title="工具调用与权限" onClick={() => w.show({ course, tab: "tools" })}><Workflow size={16} />{working.length > 0 && <span>{working.length}</span>}</button>
					<button className="ds-tool" data-testid="dsh-tasks" title="后台助教" onClick={() => w.show({ course, tab: "tasks" })}><Bot size={17} /><span>助教</span>{waiting > 0 && <em>{waiting}</em>}</button>
					<button className="ds-tool" data-testid="dsh-files" title="工作区文件" onClick={() => w.show({ course, tab: "files" })}><FolderOpen size={17} /><span>文件</span></button>
				</>}
				{!course && <button className="ds-tool" title="掌握证据" onClick={() => w.show({ tab: "mastery" })}><Waypoints size={16} /><span>{practice ? "练习记录" : "掌握证据"}</span></button>}
			</div>
		</div>
		{main?.map(a => <Approval key={a.requestId} approval={a} />)}
		{working.length > 0 && !main?.length && <button type="button" className="ds ds-running" onClick={() => w.show({ course, tab: "tools" })}>
			<Workflow size={14} />正在使用 {working.at(-1)?.tool}<span>查看过程</span></button>}
	</>;
}

export function GraphScope() {
	const w = useWorkspace();
	if (!w?.state) return null;
	return <div className="ds ds-scope lh-no-drag">
		<label className="ds-access"><Network size={15} /><span>{w.state.spaces.find(s => s.id === w.graphSpace)?.name ?? "全局图谱"}</span><ChevronDown size={12}/>
			<select aria-label="按工作区筛选图谱" value={w.graphSpace} onChange={e => w.setGraphSpace(e.target.value)}>
				<option value="">全局图谱</option>{w.state.spaces.map(s => <option value={s.id} key={s.id}>{s.name} · {s.root}</option>)}
			</select>
		</label>
		<button className="ds-tool" title="掌握证据" onClick={() => w.show({ tab: "mastery" })}><Check size={15} /><span>掌握证据</span></button>
	</div>;
}
