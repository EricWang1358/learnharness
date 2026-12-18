"use client";
import { DshPicker } from "./picker";
import { useUiText } from "../ui-language";
import { useEffect, useRef, useState } from "react";
import { ArrowUp, ArrowUpRight, Bot, Check, CircleHelp, FolderOpen, Network, Sparkles, Square, Workflow, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { Streamdown } from "streamdown";
import { backgroundRequest, chooseLane, PRACTICE_RESULTS, type CreatorTurn, type MasteryEntry } from "@/src/core";
import { errorText, useWorkspace, workspaceRequest, type Panel } from "./workspace";
import { AccessControl, Approval } from "./course-controls";
import { Tasks, Traces } from "./task-list";
import { Files } from "./files";
import { VoiceDraftButton, joinDictation } from "../dictation";

const tabs = {
	tasks: { name: "助教任务", icon: Bot }, files: { name: "文件", icon: FolderOpen },
	tools: { name: "工具过程", icon: Workflow }, create: { name: "临时工作", icon: Sparkles },
	mastery: { name: "掌握证据", icon: Network },
};
const inProgress = new Map<string,string>();
function Creator({ course }: { course: string }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const c = w.state?.courses[course];
	const revision = w.state?.creator?.[course] ?? 0;
	const [turns, setTurns] = useState<CreatorTurn[]>([]);
	const [text, update] = useState(inProgress.get(course) ?? "");
	const [pending, setPending] = useState(false);
	const [error, fail] = useState("");
	const box = useRef<HTMLTextAreaElement>(null);
	const tail = useRef<HTMLDivElement>(null);
	const change = (s: string) => { update(s); if (s) inProgress.set(course, s); else inProgress.delete(course); };
	useEffect(() => {
		let live = true;
		void workspaceRequest<CreatorTurn[]>({ action: "creator-read", course }).then(r => { if (live) setTurns(r); })
			.catch(e => { if (live) fail(errorText(e)); });
		return () => { live = false; };
	}, [revision, course]);
	useEffect(() => { if (w.panel?.focus) box.current?.focus(); }, [course, w.panel?.focus]);
	const last = turns.at(-1);
	const running = last?.status === "running";
	const busy = running || pending;
	useEffect(() => {
		if (last && tail.current) tail.current.scrollTop = tail.current.scrollHeight;
	}, [last]);
	if (!c?.spaceId) return <button className="ds-button" onClick={() => w.manage(course)}>{uiText("先为本课指定工作区")}</button>;
	const lane = chooseLane(c, text, true);
	const request = backgroundRequest(c, text);
	const side = lane === "learn" || !!request;
	const send = async () => {
		if (busy || !text.trim()) return;
		setPending(true);
		fail("");
		const result = side
			? await w.act({ action: "delegate", course, kind: request?.kind ?? "work", request: text, fromConversation: true, handout: request?.handout }, uiText("已派发后台任务，原题保留"))
			: await w.act({ action: "creator", course, text });
		if (result) change("");
		setPending(false);
	};
	return <div className="ds-creator">
		<p>{uiText("答题时可以暂时处理其他工作。原题和草稿留在左侧，关闭此栏即可继续。")}</p>
		<div ref={tail} className="ds-thread">
			{turns.map(t => <div key={t.id} className="ds-interlude" data-testid="dsh-interlude" data-status={t.status}>
				<b>{t.request}</b>
				{t.parts.map((p,i) => p.type === "thinking" ? <details key={i} open={t.status === "running"}><summary>{uiText("思考过程")}</summary><pre>{p.thinking}</pre></details>
					: <Streamdown key={i} isAnimating={t.status === "running"} components={{ img: () => null }}>{p.text}</Streamdown>)}
				{t.status === "running" && <small>{uiText("主代理处理中…")}</small>}
				{t.status === "interrupted" && <p>{uiText("上一次请求中断，请检查工具记录和文件后再决定是否重做。")}</p>}
			</div>)}
		</div>
		{error && <p className="ds-error">{error}</p>}
		<div className="ds-row"><strong>{side ? uiText("交给后台助教") : uiText("主代理直接处理")}</strong><AccessControl course={course} /></div>
		<textarea ref={box} aria-label={uiText("临时工作要求")} data-testid="dsh-creator-input" rows={3} placeholder={uiText("暂停讲课，一起改刚才的网页…")} value={text} maxLength={32000}
			onChange={e => change(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
		<div className="ds-row">
			<button className="ds-button" onClick={() => w.show()}>{uiText("回到原题")}</button>
			<VoiceDraftButton onText={s => change(joinDictation(inProgress.get(course) ?? "", s))} disabled={busy} />
			{running ? <button className="ds-button" onClick={() => void fetch("/api/activity/abort", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "turn", id: course }) })}><Square size={12} />{uiText("停止")}</button>
				: <button className="ds-button primary" data-testid="dsh-creator-send" disabled={busy || !text.trim()} onClick={() => void send()}><ArrowUp size={15} />{side ? uiText("派发") : uiText("发送")}</button>}
		</div>
	</div>;
}
function Mastery() {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const router = useRouter();
	const [rows, set] = useState<MasteryEntry[]>();
	const [query, filter] = useState("");
	const [error, fail] = useState("");
	const [refresh, reload] = useState(0);
	useEffect(() => {
		let current = true;
		fail(""); set(undefined);
		void workspaceRequest<MasteryEntry[]>({ action: "mastery", space: w.graphSpace }).then(v => { if (current) set(v); })
			.catch(e => { if (current) fail(errorText(e)); });
		return () => { current = false; };
	}, [w.graphSpace, refresh]);
	const open = async (id: string) => {
		const space = w.state?.courses[id]?.spaceId;
		if (!await w.act({ action: "switch", space: space ?? null })) return;
		w.show(); router.push("/chat/" + id);
	};
	const visible = rows?.filter(e => e.name.toLowerCase().includes(query.trim().toLowerCase()));
	return <>
		<div className="ds-row">
			<DshPicker value={w.graphSpace} label={uiText("掌握证据工作区")} onChange={w.setGraphSpace} options={[
				{ value: "", label: uiText("全部工作区") },
				...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
			]} /><button className="ds-button" onClick={() => reload(n => n + 1)}>{uiText("刷新")}</button>
		</div>
		<input className="ds-query" aria-label={uiText("搜索知识点")} value={query} onChange={e => filter(e.target.value)} placeholder={uiText("搜索知识点或课程")} />
		<p>{uiText("显示最近的作答与自评把握度。未关联到具体知识点的练习按课程列出。")}</p>
		{error && <p className="ds-error">{error}</p>}
		{!error && !visible?.length && <p>{visible ? uiText("暂无匹配的知识点或作答记录。") : uiText("读取中…")}</p>}
		{visible?.map(e => <section className="ds-evidence" data-testid="dsh-evidence" key={e.id}>
			<div className="ds-row"><h3>{e.name}</h3><small>{e.attempts.length ? e.id.startsWith("course/") ? uiText("课堂练习") : uiText("关联练习") : uiText("未测")}</small></div>
			{e.attempts.map((a,i) => <button className="ds-attempt" key={i} onClick={() => void open(a.course)} title={uiText("打开对应课程")}>
				{a.correct ? <Check size={15} /> : a.correct === null ? <CircleHelp size={15}/> : <X size={15} />}
				{a.practice ? PRACTICE_RESULTS[a.practice] : a.correct === null ? uiText("不会") : a.correct ? uiText("正确") : uiText("错误")}{a.confidence && <span>{uiText("自评")} {a.confidence}</span>}
				{a.weakEvidence && <span>{uiText("选项有提示，仅供参考")}</span>}
				<time>{new Date(a.time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })}</time><ArrowUpRight size={14} />
			</button>)}
		</section>)}
	</>;
}

export function WorkspacePanel() {
	const uiText = useUiText();
	const w = useWorkspace();
	const [width, resize] = useState(420);
	if (!w?.panel) return null;
	const { course, tab } = w.panel;
	const Icon = tabs[tab].icon;
	const session = course || w.current;
	const traces = session && w.state?.traces[session] || [];
	const jump = (v: Panel["tab"]) => w.show({ tab: v, course: session });
	return <aside aria-label={uiText(tabs[tab].name)} className="ds ds-panel" style={{ width }} data-testid="dsh-panel">
		<div className="ds-grip" role="separator" aria-label={uiText("调整右栏宽度")} aria-orientation="vertical" onPointerDown={e => {
			e.currentTarget.setPointerCapture(e.pointerId);
		}} onPointerMove={e => {
			if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(Math.min(window.innerWidth * .62, Math.max(330, window.innerWidth - e.clientX)));
		}} />
		<header className="ds-head"><Icon size={17} /><h2>{uiText(tabs[tab].name)}</h2>
			<button className="ds-icon" onClick={() => w.show()} title={uiText("关闭右栏")} aria-label={uiText("关闭右栏")} data-testid="dsh-close-panel"><X size={18} /></button>
		</header>
		{session && <nav>{(["tasks","files","tools","mastery"] as const).map(v => <button key={v} onClick={() => jump(v)} aria-pressed={tab === v}>{uiText(tabs[v].name)}</button>)}</nav>}
		<div className="ds-scroll">
			{tab === "tasks" && <Tasks course={course} />}
			{tab === "mastery" && <Mastery />}
			{course && tab === "files" && <Files key={course} course={course} />}
			{course && tab === "create" && <Creator key={course} course={course} />}
			{course && tab === "tools" && <>
				<div className="ds-row"><strong>{uiText("当前会话")}</strong><AccessControl course={course} /></div>
				<button className="ds-button" onClick={() => w.permissionCommand("/permission", course)}>{uiText("查看沙箱和审批规则 · /permission")}</button>
				{w.state?.approvals.filter(a => !a.task && a.sessionId === course).map(a => <Approval key={a.requestId} approval={a} />)}
				{!traces.length && <p>{uiText("本次打开应用后，主讲使用的工具和执行结果会出现在这里。")}</p>}
				<Traces traces={traces} />
				<button className="ds-button" onClick={() => jump("create")}><Sparkles size={15} />{uiText("查看临时工作记录")}</button>
			</>}
		</div>
	</aside>;
}
