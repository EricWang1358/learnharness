"use client";
import { useUiText } from "../ui-language";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { DshPicker } from "./picker";
import { Bot, Check, Columns2, FileText, Folder, FolderOpen, GraduationCap, LockKeyhole, Network, Shield, Sparkles, Waypoints, WandSparkles, Workflow } from "lucide-react";
import { ACCESS_NAMES, MODE_NAMES, isAccess, type AccessLevel, type DshMode, type WorkspaceApproval } from "@/src/core";
import { askAccess, useWorkspace } from "./workspace";
import { useOptionalInteractionLayers } from "../interaction-layers";
import { isInteractionScopeEligible } from "../plugin-input-focus";
import { Hint } from "@/components/ui/hint";

const modes = ["create", "learn", "smart"] as const;
const glyphs = { learn: GraduationCap, create: WandSparkles, smart: Sparkles };
const descriptions = {
	create: "主代理直接制作、修改文件，按需讲解和出题。",
	learn: "主讲带你理解和练习。需要写文件或制作作品时，交给后台助教。",
	smart: "逐轮判断分工。顺便做的事交给助教，暂停上课时由主代理接手。",
};
export function ModeChoice({ value, onChange, compact = false }: { value: DshMode; onChange: (v: DshMode) => void; compact?: boolean }) {
	const uiText = useUiText();
	const [expanded, setExpanded] = useState(false);
	return <div className="ds-segment" role="group" aria-label={uiText("会话模式")}
		data-expanded={compact ? expanded : undefined}
		onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false); }}
		onKeyDown={e => {
			if (expanded && e.key === "Escape") { e.stopPropagation(); setExpanded(false); }
		}}>{modes.map(mode => {
		const Icon = glyphs[mode];
		const name = uiText(MODE_NAMES[mode]);
		return <Hint key={mode} label={name} description={uiText(descriptions[mode])} side="bottom">
			<button type="button" data-testid={"dsh-mode-" + mode} aria-label={name}
				aria-pressed={mode === value}
				onClick={() => {
					if (compact) setExpanded(!expanded || mode !== value);
					if (mode !== value) onChange(mode);
				}}><Icon size={15} aria-hidden />{compact ? <span className="ds-mode-label"><span>{name}</span></span> : name}</button>
		</Hint>;
	})}</div>;
}

export function DraftIntro({ practice, onReview, busy }: { practice: boolean; onReview?: () => void; busy?: boolean }) {
	const uiText = useUiText();
	const w = useWorkspace();
	const mode = w?.draft.mode ?? w?.state?.flavor.mode ?? "learn";
	const Icon = glyphs[mode];
	return <div className="ds ds-intro">
		<Icon size={30} strokeWidth={1.6} />
		<h2>{practice ? uiText("开始一组练习") : mode === "create" ? uiText("今天想做点什么？") : mode === "smart" ? uiText("想学什么，或一起做点什么？") : uiText("今天想学什么？")}</h2>
		<p>{practice ? uiText("可以从图谱挑选知识点，也可以直接发来一道题。") : uiText(descriptions[mode])}
			{practice && onReview && <><br />{uiText("想练错题？先输入或口述要求，再点「从错题里抽」。")}</>}</p>
		{practice && onReview && <button type="button" className="ds-button" data-testid="practice-retest-ask"
			disabled={busy} onClick={onReview}><WandSparkles size={16} />{uiText("从错题里抽")}</button>}
		{w?.state && !w.space && <button className="ds-button" onClick={() => void w.pick()}><FolderOpen size={16} />{uiText("选择工作区")}</button>}
	</div>;
}
export function AccessControl({ course, global = false }: { course?: string; global?: boolean }) {
	const uiText = useUiText();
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
			global ? uiText("新课默认权限已更新") : uiText("本课权限已更新，已派发的任务保留派发时权限"));
		setPending(false);
	};
	const label = global ? uiText("全局默认权限") : uiText("本课权限");
	return <div className="ds-access" data-level={level}>
		<DshPicker variant={global ? "field" : "pill"} testId={global ? "dsh-default-access" : "dsh-access"} disabled={pending}
			label={label} menuTestId="dsh-access-menu" optionPrefix="dsh-access-option-" side={global ? "down" : "up"}
			title={uiText(ACCESS_NAMES[level])}
			description={selected ? [selected.description, uiText("沙箱") + " " + selected.sandbox, uiText("审批") + " " + selected.approval].filter(Boolean).join(" · ") : undefined}
			value={level} onChange={change} options={choices.flatMap(({ value, description }) => {
				if (!isAccess(value)) return [];
				const Icon = value === "read-only" ? LockKeyhole : Shield;
				return [{ value, label: uiText(ACCESS_NAMES[value]), title: description, danger: value === "danger-full-access", icon: <Icon size={15} aria-hidden /> }];
			})}>
			{level === "read-only" ? <LockKeyhole size={14} /> : <Shield size={14} />}
			<span className="ds-access-label">{uiText(ACCESS_NAMES[level])}</span>
		</DshPicker>
	</div>;
}
export function CourseActions({ course }: { course?: string }) {
	const uiText = useUiText();
	const w = useWorkspace();
	if (!w) return null;
	return <div className="ds ds-actions"><AccessControl course={course} />{course && <Hint label={uiText("派发助教任务")} description={uiText("交给助教，不打断当前进度")} side="top">
		<button type="button" data-testid="dsh-ask-assistant" aria-label={uiText("派发助教任务")}
			onClick={() => w.show({ tab: "tasks", course, focus: true })}><Bot size={17} /></button>
	</Hint>}</div>;
}

export function Approval({ approval }: { approval: WorkspaceApproval }) {
	const uiText = useUiText();
	const w = useWorkspace();
	const [pending, setPending] = useState(false);
	const answer = async (allow: boolean) => {
		setPending(true);
		await w?.act({ action: "approval", allow, requestId: approval.requestId, session: approval.sessionId });
		setPending(false);
	};
	return <div className="ds ds-approval" data-testid="dsh-approval">
		<div><b><Shield size={15} />{approval.task ? uiText("助教") : uiText("主代理")}{uiText("请求使用")} {approval.tool}</b>
			<pre>{approval.reason}</pre></div>
		<div className="ds-row"><button className="ds-button" disabled={pending} onClick={() => void answer(false)}>{uiText("拒绝")}</button>
			<button className="ds-button primary" disabled={pending} onClick={() => void answer(true)}>{uiText("仅允许这次")}</button></div>
	</div>;
}

export function CourseToolbar({ course, practice = false, parked = false }: { course?: string; practice?: boolean; parked?: boolean }) {
	const uiText = useUiText();
	const w = useWorkspace();
	const current = w?.current;
	const state = w?.state;
	const working = ((course && state?.traces[course]) || []).filter(t => t.phase !== "end");
	const main = state?.approvals.filter(a => !a.task && a.sessionId === course);
	const showRunning = working.length > 0 && !main?.length;
	const toolsLabel = uiText("工具调用与权限");
	const toolCountId = useId();
	const interactions = useOptionalInteractionLayers();
	const toolsButton = useRef<HTMLButtonElement>(null);
	const runningButton = useRef<HTMLButtonElement>(null);
	const toolsOwner = JSON.stringify([course, current, state?.active]);
	const previousToolsOwner = useRef(toolsOwner);
	const lostToolsFocus = useRef<{ button: HTMLButtonElement; owner: string } | null>(null);
	const attachRunningButton = useCallback((button: HTMLButtonElement | null) => {
		const previous = runningButton.current;
		if (!button && previous && previous.ownerDocument.activeElement === previous) {
			// Capture focus before React removes the transient shortcut.
			lostToolsFocus.current = { button: previous, owner: previousToolsOwner.current };
		}
		runningButton.current = button;
	}, []);
	useLayoutEffect(() => {
		const lost = lostToolsFocus.current;
		lostToolsFocus.current = null;
		previousToolsOwner.current = toolsOwner;
		const target = toolsButton.current;
		if (showRunning || !lost || lost.owner !== toolsOwner || !target) return;
		const { activeElement, body } = target.ownerDocument;
		// Leave focus alone if it moved, a different course took ownership,
		// or the keyboard is now owned by another interaction layer.
		if ((activeElement === body || activeElement === lost.button) && isInteractionScopeEligible(target, interactions)) {
			target.focus({ preventScroll: true });
		}
	}, [interactions, showRunning, toolsOwner]);
	const panelScope = useRef<symbol | null>(null);
	// A preference save can finish after this mounted course has changed.
	// Only its panel effect belongs to the old toolbar, not the save itself.
	useLayoutEffect(() => {
		panelScope.current = Symbol(current ?? course);
		return () => { panelScope.current = null; };
	}, [course, current]);
	if (!w) return null;
	const prefs = course ? state?.courses[course] : undefined;
	const mode = course ? prefs?.mode ?? "learn" : w.draft.mode ?? state?.flavor.mode ?? "learn";
	const space = course ? state?.spaces.find(s => s.id === prefs?.spaceId) : w.space;
	const change = (v: DshMode) => {
		if (!course) { w.setDraft({ ...w.draft, mode: v }); return; }
		const scope = panelScope.current;
		const panel = w.panel;
		void w.act({ action: "course", course, mode: v }).then(result => {
			if (!result || !scope || panelScope.current !== scope) return;
			if (v === "create" && parked) w.show({ tab: "create", course, focus: true });
			// Close only the Creator panel this save was meant to leave.
			if (v === "learn" && panel?.tab === "create") w.closePanelIfCurrent(panel);
		});
	};
	const tasks = state?.tasks.filter(t => t.course === course) ?? [];
	const waiting = tasks.filter(t => !["completed", "cancelled"].includes(t.status)).length;
	const latest = tasks.find(t => t.file && !t.unchanged && t.status === "completed");
	return <>
		<div className={"ds ds-toolbar lh-no-drag" + (!course ? " draft" : "")} data-testid="dsh-toolbar">
			<Hint label={space ? uiText("打开工作区") : uiText("选择本机文件夹")} description={space?.root} side="bottom">
				<button type="button" className="ds-crumb" data-testid="dsh-course-space"
					onClick={() => space ? w.openFolder(space.id) : course ? w.manage(course) : void w.pick()}>
					<Folder size={16} /><span>{space?.name ?? (course ? uiText("归入工作区") : uiText("选择工作区"))}</span>
				</button>
			</Hint>
			<ModeChoice compact value={mode} onChange={change} />
			{mode === "smart" && course && <DshPicker variant="compact" className="ds-lane" testId="dsh-lane"
				label={uiText("纠正下一轮分工")} title={uiText("纠正下一轮分工")} description={uiText("可以为下一轮指定分工，之后继续自动判断")}
				value={prefs?.nextLane ?? ""} options={[
					{ value: "", label: uiText("自动判断"), icon: <Sparkles size={15} /> },
					{ value: "learn", label: uiText("下轮由主讲带学"), icon: <GraduationCap size={15} /> },
					{ value: "create", label: uiText("下轮由主代理创造"), icon: <WandSparkles size={15} /> },
				]} onChange={v => {
					const scope = panelScope.current;
					void w.act({ action: "course", course, nextLane: v || null }).then(r => {
						if (r && scope && panelScope.current === scope && parked && v === "create") w.show({ tab: "create", course, focus: true });
					});
				}}>
				<span>{prefs?.nextLane ? uiText("下轮") : prefs?.lastLane ? uiText("本轮") : uiText("自动")}{!prefs?.nextLane && prefs?.lastAssistant ? " " + uiText("· 后台助教") : (prefs?.nextLane ?? prefs?.lastLane) === "create" ? " " + uiText("· 主代理创造") : " " + uiText("· 主讲带学")}</span>
			</DshPicker>}
			<div className="ds-row ds-right">
				{course && <>
					{parked && mode !== "learn" && <Hint label={uiText("临时工作")} description={uiText("保留原题和草稿，另开本课工作栏")} side="bottom">
						<button className="ds-tool" data-testid="dsh-park" onClick={() => w.show({ tab: "create", course, focus: true })}><Columns2 size={16} /><span>{uiText("临时工作")}</span></button>
					</Hint>}
					{latest?.file && <Hint label={uiText("打开")} description={latest.file} side="bottom">
						<button className="ds-tool ds-completed" data-testid="dsh-result"
							onClick={() => w.show({ tab: "files", course, path: latest.file })}><FileText size={16} /><span>{latest.kind === "notes" ? uiText("笔记") : uiText("成果")}</span></button>
					</Hint>}
					<Hint label={toolsLabel} side="bottom">
						<button ref={toolsButton} className="ds-tool" data-testid="dsh-tools" aria-label={toolsLabel}
							aria-describedby={working.length > 0 ? toolCountId : undefined} onClick={() => w.show({ course, tab: "tools" })}>
							<Workflow size={16} aria-hidden />{working.length > 0 && <span aria-hidden="true">{working.length}</span>}
						</button>
					</Hint>
					{working.length > 0 && <span id={toolCountId} className="sr-only">
						{uiText("运行中的工具：{count}").replace("{count}", String(working.length))}
					</span>}
					<Hint label={uiText("后台助教")} side="bottom">
						<button className="ds-tool" data-testid="dsh-tasks" onClick={() => w.show({ course, tab: "tasks" })}><Bot size={17} /><span>{uiText("助教")}</span>{waiting > 0 && <em>{waiting}</em>}</button>
					</Hint>
					<Hint label={uiText("工作区文件")} side="bottom">
						<button className="ds-tool" data-testid="dsh-files" onClick={() => w.show({ course, tab: "files" })}><FolderOpen size={17} /><span>{uiText("文件")}</span></button>
					</Hint>
				</>}
				{!course && <Hint label={practice ? uiText("练习记录") : uiText("掌握证据")} side="bottom">
					<button className="ds-tool" onClick={event => w.show({ tab: "mastery", returnFocus: practice ? event.currentTarget : undefined })}><Waypoints size={16} /><span>{practice ? uiText("练习记录") : uiText("掌握证据")}</span></button>
				</Hint>}
			</div>
		</div>
		{main?.map(a => <Approval key={a.requestId} approval={a} />)}
		{showRunning && <button ref={attachRunningButton} type="button" className="ds ds-running" onClick={() => w.show({ course, tab: "tools" })}>
			<Workflow size={14} />{uiText("正在使用")} {working.at(-1)?.tool}<span>{uiText("查看过程")}</span></button>}
	</>;
}

export function GraphScope() {
	const uiText = useUiText();
	const w = useWorkspace();
	if (!w?.state) return null;
	return <div className="ds ds-scope lh-no-drag">
		<DshPicker variant="compact" className="ds-access" label={uiText("按工作区筛选图谱")} value={w.graphSpace}
			onChange={w.setGraphSpace} options={[{ value: "", label: uiText("全局图谱") },
				...w.state.spaces.map(s => ({ value: s.id, label: s.name, hint: s.root }))]}>
			<Network size={15} /><span className="ds-access-label">{w.state.spaces.find(s => s.id === w.graphSpace)?.name ?? uiText("全局图谱")}</span>
		</DshPicker>
		<Hint label={uiText("掌握证据")} side="bottom">
			<button className="ds-tool" onClick={event => w.show({ tab: "mastery", returnFocus: event.currentTarget })}><Check size={15} /><span>{uiText("掌握证据")}</span></button>
		</Hint>
	</div>;
}
