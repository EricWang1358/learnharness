"use client";
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUpRight, ArrowUp, Bot, ChevronDown, ChevronRight, FileText, ListChecks, RotateCw, Square, Wrench } from "lucide-react";
import { useRouter } from "next/navigation";
import { ACCESS_NAMES, assistantIntent, requestsHandout, type AssistantInfo, type AssistantKind, type AssistantModel, type WorkspaceFile, type WorkspaceTrace } from "@/src/core";
import { VoiceDraftButton, joinDictation } from "../dictation";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";
import { AccessControl, Approval } from "./course-controls";
import { Conflict } from "./files";

type JobDetail = { request: string; current?: WorkspaceFile; incoming?: string; model?: AssistantModel; tools: WorkspaceTrace[] };
const kinds = { notes: "课堂笔记", handout: "复习讲义", work: "其他任务" };
const labels = { queued: "排队中", running: "进行中", completed: "已完成", failed: "未完成", cancelled: "已取消", approval: "等待授权", conflict: "修改冲突", review: "待确认" };

export function Traces({ traces }: { traces: WorkspaceTrace[] }) {
	return <div className="ds-traces">
		{[...traces].reverse().map(t => <details key={t.callId} data-testid="dsh-trace">
			<summary><Wrench size={14} /><span>{t.tool}</span><small>{t.phase !== "end" ? "进行中" : t.isError ? "失败" : "已完成"}</small></summary>
			{t.text && <pre>{t.text}</pre>}
			<time>{new Date(t.timestamp).toLocaleString("zh-CN")}</time>
		</details>)}
	</div>;
}
function Job({ task: t, showCourse }: { task: AssistantInfo; showCourse: boolean }) {
	const w = useWorkspace()!;
	const router = useRouter();
	const [open, set] = useState(w.panel?.task === t.id || t.status === "conflict");
	const [details, update] = useState<JobDetail>();
	const [revision, refresh] = useState(0);
	const [busy, wait] = useState(false);
	const [message, fail] = useState("");
	const course = w.state?.courses[t.course];
	const space = w.state?.spaces.find(s => s.id === course?.spaceId);
	const approvals = w.state?.approvals.filter(a => a.task === t.id) ?? [];
	const jump = async () => {
		if (!space || !await w.act({ action: "switch", space: space.id })) return;
		w.show({ tab: "tasks", course: t.course, task: t.id });
		router.push("/chat/" + t.course);
	};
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
	return <div className="ds-job" data-status={t.status} data-testid="dsh-task">
		<button className="ds-job-head" aria-expanded={open} onClick={() => set(!open)}>
			{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<b>{t.title}</b><small>{approvals.length ? "等待审批" : labels[t.status]}</small>
		</button>
		{showCourse && <button className="ds-link" onClick={() => void jump()}>{space?.name} · 返回课程<ArrowUpRight size={13} /></button>}
		{t.stage !== labels[t.status] && <p>{t.stage}</p>}
		{t.file && t.status === "completed" && <button className="ds-artifact" data-testid="dsh-task-output" title={t.file}
			onClick={() => w.show({ tab: "files", course: t.course, path: t.file })}><FileText size={16} /><span>{t.file.split("/").at(-1)}</span><ArrowUpRight size={15} /></button>}
		{t.summary && (open || t.kind === "work") && <pre>{t.summary}</pre>}
		{approvals.map(a => <Approval key={a.requestId} approval={a} />)}
		{open && <div className="ds-detail">
			{message && <p className="ds-error">{message}</p>}
			{details && <><p>{details.request}</p><small>{ACCESS_NAMES[t.permission]}{details.model && " · " + details.model.model} · {new Date(t.updated).toLocaleString("zh-CN")}</small>
				{details.tools.length > 0 && <Traces traces={details.tools} />}
				{t.status === "conflict" && details.current && details.incoming !== undefined && <Conflict key={details.current.revision} current={details.current} incoming={details.incoming}
					busy={busy} onKeep={() => void resolve("keep")} onSave={text => void resolve("merge", text)} />}</>}
		</div>}
		{(cancellable || t.status === "failed" || open) && <div className="ds-row ds-job-actions">
			{t.status === "approval" && <AccessControl course={t.course} />}
			{(t.status === "review" || t.status === "failed" || (t.status === "approval" && course?.permission !== "read-only")) &&
				<button className="ds-button" disabled={busy} onClick={() => void resolve("resume")}><RotateCw size={14} />{t.status === "review" ? "确认继续" : "重试"}</button>}
			{t.status === "conflict" && !open && <button className="ds-button" onClick={() => set(true)}>查看差异</button>}
			{cancellable && <button className="ds-button" disabled={busy} onClick={() => void resolve("cancel")}><Square size={11} />取消</button>}
			{open && <button className="ds-icon" title="刷新详情" onClick={() => refresh(n => n + 1)}><RotateCw size={14} /></button>}
		</div>}
	</div>;
}

const taskDrafts = new Map<string, string>();
function Delegate({ course }: { course: string }) {
	const w = useWorkspace()!;
	const prefs = w.state?.courses[course];
	const [kind, select] = useState<AssistantKind | "auto">("auto");
	const [request, set] = useState(taskDrafts.get(course) ?? "");
	const [busy, wait] = useState(false);
	const input = useRef<HTMLTextAreaElement>(null);
	useEffect(() => { if (w.panel?.focus) input.current?.focus(); }, [w.panel]);
	const change = (s: string) => { set(s); if (s) taskDrafts.set(course, s); else taskDrafts.delete(course); };
	const send = async (preset?: AssistantKind) => {
		if (!prefs?.spaceId) { w.manage(course); return; }
		const text = request.trim();
		const type = preset ?? (kind === "auto" ? assistantIntent(text) ?? "work" : kind);
		if (busy || (!text && type === "work")) return;
		const handout = type === "notes" && requestsHandout(text);
		wait(true);
		const result = await w.act({ action: "delegate", course, kind: type, handout, request: text ||
			(type === "notes" ? "整理本课已讲知识点、例题与错因，持续更新这份课堂笔记。" : "根据本课错题和难点整理一份复习讲义。") });
		wait(false);
		if (result) change("");
	};
	if (!prefs?.spaceId) return <button className="ds-button" onClick={() => w.manage(course)}>先把课程归入工作区</button>;
	return <div className="ds-delegate">
		<div className="ds-row"><Bot size={17} /><strong>交给助教</strong><AccessControl course={course} /></div>
		<textarea ref={input} data-testid="dsh-task-input" aria-label="后台任务要求" placeholder="顺便把例题和错题整理成讲义…" rows={3}
			value={request} maxLength={8000} disabled={busy} onChange={e => change(e.target.value)}
			onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
		<div className="ds-row"><select aria-label="助教任务类型" value={kind} onChange={e => select(e.target.value as AssistantKind | "auto")}>
			<option value="auto">按要求判断</option>{Object.entries(kinds).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
		</select>
			<VoiceDraftButton disabled={busy} onText={s => change(joinDictation(taskDrafts.get(course) ?? "", s))} />
			<button type="button" className="ds-button primary" data-testid="dsh-task-send" aria-label="派发任务" title="派发任务 · Ctrl + Enter"
				disabled={busy || (!request.trim() && (kind === "auto" || kind === "work"))} onClick={() => void send()}><ArrowUp size={16} />派发</button>
		</div>
		{!request && <div className="ds-row ds-quick"><button className="ds-button" data-testid="dsh-take-notes" disabled={busy} onClick={() => void send("notes")}><FileText size={14} />{prefs.notes ? "更新笔记" : "开始记笔记"}</button>
			<button className="ds-button" disabled={busy} onClick={() => void send("handout")}><ListChecks size={14} />生成讲义</button></div>}
		<label className="ds-check"><input type="checkbox" checked={prefs.notes} onChange={e => void w.act({ action: "course", course, notes: e.target.checked })} />持续更新本课笔记</label>
	</div>;
}

export function Tasks({ course }: { course?: string }) {
	const w = useWorkspace()!;
	const jobs = (w.state?.tasks ?? []).filter(t => !course || t.course === course);
	const urgent = new Set(["conflict", "approval", "review"]);
	const sorted = jobs.sort((a,b) => Number(urgent.has(b.status)) - Number(urgent.has(a.status)) || b.updated - a.updated);
	return <>
		{course && <Delegate key={course} course={course} />}
		{!course && w.state?.approvals.filter(a => !a.task).map(a => <Approval key={a.requestId} approval={a} />)}
		<div className="ds-row ds-title"><h3>{course ? "本课任务" : "全部工作区"}</h3>
			{course && <button className="ds-link" onClick={() => w.show({ tab: "tasks" })}>查看全部<ArrowDown size={13} /></button>}
			{!course && w.current && <button className="ds-link" onClick={() => w.show({ tab: "tasks", course: w.current })}>只看本课</button>}
		</div>
		{!jobs.length && <p>暂无后台任务。助教完成后会把文件放在这里，课堂可以继续。</p>}
		{sorted.map(t => <Job key={t.id} task={t} showCourse={!course} />)}
	</>;
}
