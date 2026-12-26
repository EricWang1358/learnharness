"use client";
import { DshPicker } from "./picker";
import { useUiLanguage, useUiText } from "../ui-language";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUpRight, ArrowUp, Bot, ChevronRight, FileText, ListChecks, RotateCw, Square, Wrench } from "lucide-react";
import { Streamdown } from "streamdown";
import { useRouter } from "next/navigation";
import { ACCESS_NAMES, assistantGroups, assistantIntent, requestsHandout, sumAssistantUsage, type AssistantInfo, type AssistantKind, type AssistantModel, type WorkspaceFile, type WorkspaceTrace } from "@/src/core";
import { VoiceDraftButton, joinDictation } from "../dictation";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";
import { AccessControl, Approval } from "./course-controls";
import { Conflict } from "./files";
import { Hint } from "@/components/ui/hint";

type JobDetail = { request: string; summary?: string; current?: WorkspaceFile; incoming?: string; model?: AssistantModel; tools: WorkspaceTrace[] };
const kinds = { notes: "课堂笔记", handout: "复习讲义", work: "其他任务" };
const labels = { queued: "排队中", running: "进行中", completed: "已完成", failed: "未完成", cancelled: "已取消", approval: "等待授权", conflict: "修改冲突", review: "待确认" };

export function Traces({ traces }: { traces: WorkspaceTrace[] }) {
	const uiText = useUiText();
	const lang = useUiLanguage();
	if (!traces.length) return null;
	const running = traces.filter(t => t.phase !== "end").length;
	const failed = traces.filter(t => t.phase === "end" && t.isError).length;
	return <details className="ds-traces" data-testid="dsh-traces">
		<summary>
			<ChevronRight size={13} className="ds-caret" />
			<span>{uiText("工具调用 ·")} {traces.length}</span>
			{running > 0 && <small>{running} {uiText("进行中")}</small>}
			{failed > 0 && <small className="ds-error">{failed} {uiText("失败")}</small>}
			{!running && !failed && <small>{uiText("已完成")}</small>}
		</summary>
		{[...traces].reverse().map(t => <details key={t.callId} data-testid="dsh-trace">
			<summary><Wrench size={14} /><span>{t.tool}</span><small>{t.phase !== "end" ? uiText("进行中") : t.isError ? uiText("失败") : uiText("已完成")}</small></summary>
			{t.text && <pre>{t.text}</pre>}
			<time>{new Date(t.timestamp).toLocaleString(lang === "en" ? "en" : "zh-CN")}</time>
		</details>)}
	</details>;
}

export function TaskMarkdown({ text }: { text: string }) {
	return <article className="ds-markdown ds-task-answer" data-testid="dsh-task-answer">
		<Streamdown mode="static" controls={false} components={{
			img: () => null,
			a: ({ children }) => <span>{children}</span>,
			table: ({ children }) => <div className="ds-table-scroll"><table>{children}</table></div>,
		}}>{text}</Streamdown>
	</article>;
}

function TaskUsage({ tasks, detail = false }: { tasks: AssistantInfo[]; detail?: boolean }) {
	const t = useUiText(), lang = useUiLanguage();
	const n = (value: number) => value.toLocaleString(lang === "en" ? "en" : "zh-CN");
	const { calls, reported, total, input, output, cacheReports, cacheRead } =
		sumAssistantUsage(tasks.flatMap(job => job.usage ? [job.usage] : []));
	const missing = tasks.some(job => job.status === "completed" && !job.usage);
	if (!calls && !missing) return null;
	return <div className="ds-note-usage" data-testid={detail ? "dsh-note-call" : "dsh-note-total"}>
		{calls > 0 && <span>{t("调用 {count} 次").replace("{count}", n(calls))}</span>}
		{reported > 0 && <span>{n(total)} Token</span>}
		{(!reported || missing || reported < calls) && <span>{t(reported ? "部分用量未上报" : "用量未上报")}</span>}
		{detail && reported > 0 && <>
			<span>{t("输入")} {n(input)}</span><span>{t("输出")} {n(output)}</span>
			<span>{cacheReports ? t("缓存读取") + " " + n(cacheRead) : t("缓存未上报")}
				{cacheReports > 0 && cacheReports < calls && " (" + cacheReports + "/" + calls + ")"}</span>
		</>}
	</div>;
}

function CourseLink({ task: t }: { task: AssistantInfo }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const router = useRouter();
	const space = w.state?.spaces.find(s => s.id === (t.spaceId ?? w.state?.courses[t.course]?.spaceId));
	return <button className="ds-link" onClick={async () => {
		if (!space || !await w.act({ action: "switch", space: space.id })) return;
		w.show({ tab: "tasks", course: t.course, task: t.id });
		router.push("/chat/" + t.course);
	}}>{space?.name} {uiText("· 返回课程")}<ArrowUpRight size={13} /></button>;
}

function Artifact({ task: t }: { task: AssistantInfo }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	if (!t.file) return null;
	return <Hint label={uiText("打开")} description={t.file} side="left">
		<button className="ds-artifact" data-testid="dsh-task-output"
			onClick={() => w.show({ tab: "files", course: t.course, path: t.file })}><FileText size={16} /><span>{t.file.split("/").at(-1)}</span><ArrowUpRight size={15} /></button>
	</Hint>;
}

function TaskReport({ task }: { task: AssistantInfo }) {
	const uiText = useUiText();
	if (task.reported === undefined) return null;
	return <small data-testid="dsh-task-report">{uiText(task.reported ? "摘要已随本课消息发送" : "摘要待随本课消息发送")}</small>;
}

function Job({ task: t, showCourse, compact = false }: { task: AssistantInfo; showCourse: boolean; compact?: boolean }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const [open, set] = useState(w.panel?.task === t.id || t.status === "conflict");
	const lang = useUiLanguage();
	const [details, update] = useState<JobDetail>();
	const [revision, refresh] = useState(0);
	const [busy, wait] = useState(false);
	const [message, fail] = useState("");
	const course = w.state?.courses[t.course];
	const approvals = w.state?.approvals.filter(a => a.task === t.id) ?? [];
	useEffect(() => {
		if (!open) return;
		let live = true;
		fail("");
		void workspaceRequest<JobDetail>({ action: "task", task: t.id }).then(data => { if (live) update(data); }).catch(e => { if (live) fail(errorText(e)); });
		return () => { live = false; };
	}, [open, t.id, t.updated, revision, approvals.length]);
	const resolve = async (next: string, text?: string) => {
		if (busy) return;
		wait(true);
		const done = await w.act({ action: "resolve", task: t.id, next, revision: details?.current?.revision, text });
		wait(false);
		if (!done) refresh(x => x + 1);
	};
	const cancellable = !["cancelled", "completed", "failed"].includes(t.status);
	const title = compact ? new Date(t.updated).toLocaleString(lang === "en" ? "en" : "zh-CN", {
		month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
	}) : t.title;
	return <div className={compact ? "ds-note-update" : "ds-job"} data-status={t.status} data-testid={compact ? "dsh-note-update" : "dsh-task"}>
		<button className="ds-job-head" title={title} aria-expanded={open} onClick={() => set(!open)}>
			<ChevronRight size={15} className={`transition-transform duration-150 ease-[var(--lh-ease-apple)] motion-reduce:transition-none ${open ? "rotate-90" : ""}`} /><b>{title}</b><small>{approvals.length ? uiText("等待审批") : uiText(labels[t.status])}</small>
		</button>
		{showCourse && <CourseLink task={t} />}
		{t.stage !== labels[t.status] && <p>{uiText(t.stage)}</p>}
		<TaskReport task={t} />
		{!compact && t.status === "completed" && <Artifact task={t} />}
		{compact && <>
			{(t.change || t.summary) && <p>{t.change || uiText(t.summary!)}</p>}
			<TaskUsage tasks={[t]} detail />
		</>}
		{!compact && t.summary && (open || t.kind === "work") && <TaskMarkdown text={t.kind === "work" ? (open && details?.summary || t.summary) : uiText(t.summary)} />}
		{approvals.map(a => <Approval key={a.requestId} approval={a} />)}
		{open && <div className="ds-detail lh-panel-enter">
			{message && <p className="ds-error">{message}</p>}
			{details && <>{details.request !== t.title && <p>{details.request}</p>}<small>{uiText(ACCESS_NAMES[t.permission])}{details.model && " · " + details.model.model} · {new Date(t.updated).toLocaleString(lang === "en" ? "en" : "zh-CN")}</small>
				{details.tools.length > 0 && <Traces traces={details.tools} />}
				{t.status === "conflict" && details.current && details.incoming !== undefined && <Conflict key={details.current.revision} current={details.current} incoming={details.incoming}
					busy={busy} onKeep={() => void resolve("keep")} onSave={text => void resolve("merge", text)} />}</>}
		</div>}
		{(cancellable || t.status === "failed" || open) && <div className="ds-row ds-job-actions">
			{t.status === "approval" && <AccessControl course={t.course} />}
			{(t.status === "review" || t.status === "failed" || (t.status === "approval" && course?.permission !== "read-only")) &&
				<button className="ds-button" disabled={busy} onClick={() => void resolve("resume")}><RotateCw size={14} />{t.status === "review" ? uiText("确认继续") : uiText("重试")}</button>}
			{t.status === "conflict" && !open && <button className="ds-button" onClick={() => set(true)}>{uiText("查看差异")}</button>}
			{cancellable && <button className="ds-button" disabled={busy} onClick={() => void resolve("cancel")}><Square size={11} />{uiText("取消")}</button>}
			{open && <Hint label={uiText("刷新详情")} side="top">
				<button className="ds-icon" aria-label={uiText("刷新详情")} onClick={() => refresh(n => n + 1)}><RotateCw size={14} /></button>
			</Hint>}
		</div>}
	</div>;
}

const urgent = new Set(["conflict", "approval", "review"]);

function NoteCard({ tasks, showCourse }: { tasks: AssistantInfo[]; showCourse: boolean }) {
	const uiText = useUiText(), w = useWorkspace()!;
	const head = tasks[0]!;
	const saved = tasks.find(t => t.status === "completed" && !t.unchanged);
	const focused = tasks.some(t => t.id === w.panel?.task);
	const [open, setOpen] = useState(focused || urgent.has(head.status));
	const visible = open ? tasks : tasks.filter(t => urgent.has(t.status) || t.status === "running" || t.status === "queued" ||
		(t === head && t.status === "failed") || w.state?.approvals.some(a => a.task === t.id));
	return <div className="ds-job ds-note" data-status={head.status} data-testid="dsh-task">
		<button className="ds-job-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
			<ChevronRight size={15} className={`transition-transform duration-150 ease-[var(--lh-ease-apple)] motion-reduce:transition-none ${open ? "rotate-90" : ""}`} /><b>{uiText("课堂笔记")}</b><small>{uiText(labels[head.status])}</small>
		</button>
		{showCourse && <CourseLink task={head} />}
		{!open && saved && <>
			<p className="ds-note-change">{saved.change || uiText(saved.summary || "已保存到工作区")}</p>
			<TaskReport task={saved} />
		</>}
		<TaskUsage tasks={tasks} />
		{saved && <Artifact task={saved} />}
		{visible.map(t => <Job key={t.id} task={t} showCourse={false} compact />)}
	</div>;
}

const taskDrafts = new Map<string, { text: string }>();
function Delegate({ course }: { course: string }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const prefs = w.state?.courses[course];
	const [kind, select] = useState<AssistantKind | "auto">("auto");
	const [request, set] = useState(taskDrafts.get(course)?.text ?? "");
	const [busy, wait] = useState(false);
	const input = useRef<HTMLTextAreaElement>(null);
	useEffect(() => { if (w.panel?.focus) input.current?.focus(); }, [w.panel]);
	const change = (s: string) => { set(s); if (s) taskDrafts.set(course, { text: s }); else taskDrafts.delete(course); };
	const wrapUp = async () => {
		if (busy) return;
		wait(true);
		try {
			const result = await workspaceRequest<{ current: boolean }>({ action: "wrap-up-notes", course });
			await w.reload();
			if (result.current) w.notice(uiText("课堂笔记已是最新版本"));
		} catch (e) {
			w.notice(uiText(errorText(e)), true);
		} finally { wait(false); }
	};
	const send = async (preset?: AssistantKind) => {
		if (!prefs?.spaceId) { w.manage(course); return; }
		const text = request.trim();
		const type = preset ?? (kind === "auto" ? assistantIntent(text) ?? "work" : kind);
		if (busy || (!text && type === "work")) return;
		const handout = type === "notes" && requestsHandout(text);
		const submitted = taskDrafts.get(course);
		wait(true);
		const result = await w.act({ action: "delegate", course, kind: type, handout, request: text ||
			(type === "notes" ? "整理本课已讲知识点、例题与错因，持续更新这份课堂笔记。" : "根据本课错题和难点整理一份复习讲义。") });
		wait(false);
		// The panel can reopen with a newer draft while this request is pending.
		if (result && taskDrafts.get(course) === submitted) change("");
	};
	if (!prefs?.spaceId) return <button className="ds-button" onClick={() => w.manage(course)}>{uiText("先把课程归入工作区")}</button>;
	return <div className="ds-delegate">
		<div className="ds-row"><Bot size={17} /><strong>{uiText("交给助教")}</strong><AccessControl course={course} /></div>
		<textarea ref={input} data-testid="dsh-task-input" aria-label={uiText("后台任务要求")} placeholder={uiText("顺便把例题和错题整理成讲义…")} rows={3}
			value={request} maxLength={8000} disabled={busy} onChange={e => change(e.target.value)}
			onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
		<div className="ds-row"><DshPicker label={uiText("助教任务类型")} value={kind} onChange={v => select(v as AssistantKind | "auto")}
			options={[{ value: "auto", label: uiText("按要求判断") }, ...Object.entries(kinds).map(([value, label]) => ({ value, label: uiText(label) }))]} />
			<VoiceDraftButton disabled={busy} onText={s => change(joinDictation(taskDrafts.get(course)?.text ?? "", s))} />
			<Hint label={uiText("派发任务")} binding="mod+enter" side="top">
				<button type="button" className="ds-button primary" data-testid="dsh-task-send" aria-label={uiText("派发任务")}
					disabled={busy || (!request.trim() && (kind === "auto" || kind === "work"))} onClick={() => void send()}><ArrowUp size={16} />{uiText("派发")}</button>
			</Hint>
		</div>
		{!request && <div className="ds-row ds-quick"><button className="ds-button" data-testid="dsh-take-notes" disabled={busy} onClick={() => void send("notes")}><FileText size={14} />{prefs.notes ? uiText("更新笔记") : uiText("开始记笔记")}</button>
			<button className="ds-button" data-testid="dsh-wrap-up-notes" disabled={busy} onClick={() => void wrapUp()}>{uiText("结课整理")}</button>
			<button className="ds-button" disabled={busy} onClick={() => void send("handout")}><ListChecks size={14} />{uiText("生成讲义")}</button></div>}
		<label className="ds-check"><input type="checkbox" checked={prefs.notes} onChange={e => void w.act({ action: "course", course, notes: e.target.checked })} />{uiText("持续更新本课笔记")}</label>
		{prefs.notes && <small>{uiText("授课在开课、摸底结束、答错、选「我还不会」或结课时更新。练习和错题复测只在借助提示完成、未解决或整组结束时更新。其他作答和讲解随下次更新补上。")}</small>}
	</div>;
}

export function Tasks({ course }: { course?: string }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const sourceTasks = w.state?.tasks;
	const groups = useMemo(() => {
		const jobs = (sourceTasks ?? []).filter(t => !course || t.course === course);
		jobs.sort((a,b) => Number(urgent.has(b.status)) - Number(urgent.has(a.status)) || b.updated - a.updated);
		return assistantGroups(jobs);
	}, [sourceTasks, course]);
	return <>
		{course && <Delegate key={course} course={course} />}
		{!course && w.state?.approvals.filter(a => !a.task).map(a => <Approval key={a.requestId} approval={a} />)}
		<div className="ds-row ds-title"><h3>{course ? uiText("本课任务") : uiText("全部工作区")}</h3>
			{course && <button className="ds-link" onClick={() => w.show({ tab: "tasks" })}>{uiText("查看全部")}<ArrowDown size={13} /></button>}
			{!course && w.current && <button className="ds-link" onClick={() => w.show({ tab: "tasks", course: w.current })}>{uiText("只看本课")}</button>}
		</div>
		{!groups.size && <p>{uiText("暂无后台任务。助教完成后会把文件放在这里，课堂可以继续。")}</p>}
		{Array.from(groups, ([key, tasks]) => {
			const t = tasks[0]!;
			const focus = tasks.find(item => item.id === w.panel?.task)?.id ?? "";
			return t.kind === "notes" && t.file
				? <NoteCard key={key + focus} tasks={tasks} showCourse={!course} />
				: <Job key={key + focus} task={t} showCourse={!course} />;
		})}
	</>;
}
