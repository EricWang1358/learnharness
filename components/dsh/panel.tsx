"use client";
import { playExitGhost } from "../host-dialog";
import { DshPicker } from "./picker";
import { useUiLanguage, useUiText } from "../ui-language";
import { useOptionalInteractionLayers } from "../interaction-layers";
import { isInteractionScopeEligible } from "../plugin-input-focus";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, ArrowUpRight, Bot, Check, CircleHelp, FolderOpen, Network, Sparkles, Square, Workflow, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { Streamdown } from "streamdown";
import { backgroundRequest, chooseLane, PRACTICE_RESULTS, type CreatorTurn, type MasteryEntry } from "@/src/core";
import { errorText, useWorkspace, workspaceRequest, type Panel, type QuestionTarget } from "./workspace";
import { AccessControl, Approval } from "./course-controls";
import { Tasks, Traces } from "./task-list";
import { Files } from "./files";
import { DictationBar, isDictationActive, useDictation, joinDictation } from "../dictation";
import { Hint } from "@/components/ui/hint";

const tabs = {
	tasks: { name: "助教任务", icon: Bot }, files: { name: "文件", icon: FolderOpen },
	tools: { name: "工具过程", icon: Workflow }, create: { name: "临时工作", icon: Sparkles },
	question: { name: "问主老师", icon: CircleHelp },
	mastery: { name: "掌握证据", icon: Network },
};
type CreatorDraft = Readonly<{ text: string }>;
const inProgress = new Map<string, CreatorDraft>();

type FollowUpDraft = Readonly<{ text: string; pending: boolean }>;
const emptyFollowUp: FollowUpDraft = { text: "", pending: false };
// Resuming the question unmounts the side panel but does not cancel an accepted
// follow-up. Its editor and request share the same window-local question entry.
const followUps = new Map<string, FollowUpDraft>();
const followUpListeners = new Set<() => void>();
const readFollowUp = (key?: string) => (key && followUps.get(key)) || emptyFollowUp;
function subscribeFollowUps(listener: () => void) {
	followUpListeners.add(listener);
	return () => { followUpListeners.delete(listener); };
}
function writeFollowUp(key: string, draft: FollowUpDraft) {
	if (draft.text || draft.pending) followUps.set(key, draft);
	else followUps.delete(key);
	for (const listener of followUpListeners) listener();
}

type StopPhase = "sending" | "checking" | "requested" | "failed";
type StopAttempt = { turn: string; phase: StopPhase };
const stopInFlight = (attempt?: StopAttempt) => attempt?.phase === "sending" || attempt?.phase === "checking";
const stillRunning = (history: CreatorTurn[], turn: string) => history.some(entry => entry.id === turn && entry.status === "running");

function useInterludeStops() {
	const latest = useRef(new Map<string, StopAttempt>());
	const [shown, show] = useState<ReadonlyMap<string, StopAttempt>>(() => new Map());
	const put = useCallback((course: string, attempt?: StopAttempt) => {
		if (attempt) latest.current.set(course, attempt);
		else latest.current.delete(course);
		show(new Map(latest.current));
	}, []);
	const reconcile = useCallback((course: string, history: CreatorTurn[]) => {
		const current = latest.current.get(course);
		if (current && !stopInFlight(current) && !stillRunning(history, current.turn)) put(course);
	}, [put]);
	const request = async (course: string, turn: string, isCurrent: () => boolean, read: () => Promise<CreatorTurn[] | undefined>) => {
		const previous = latest.current.get(course);
		if (!isCurrent() || stopInFlight(previous) || (previous?.turn === turn && previous.phase === "requested")) return;
		const retry = previous?.turn === turn && previous.phase === "failed";
		let attempt: StopAttempt = { turn, phase: retry ? "checking" : "sending" };
		put(course, attempt);
		const change = (phase?: StopPhase) => {
			if (latest.current.get(course) !== attempt) return false;
			if (phase) {
				attempt = { turn, phase };
				put(course, attempt);
			} else put(course);
			return true;
		};
		// An unconfirmed stop belongs to the turn, not the pane that
		// requested it. Reopening the same turn must still require a read.
		const failed = () => change("failed");
		try {
			if (retry) {
				// A refusal can arrive after the stop was accepted. Do not
				// send a second stop unless this exact reply still runs.
				const history = await read();
				if (history && !stillRunning(history, turn)) { change(); return; }
				if (!isCurrent() || !history) { failed(); return; }
				if (!change("sending")) return;
			}
			const response = await fetch("/api/activity/abort", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ kind: "turn", id: course }),
				signal: AbortSignal.timeout(30000),
			});
			const result = await response.json().catch(() => null) as { ok?: boolean; reason?: string } | null;
			if (response.ok && result?.ok === true) {
				// An acknowledgement is not an interrupted journal entry.
				if (change("requested") && isCurrent()) await read();
				return;
			}
			if (response.status === 409 && result?.reason === "not_running") {
				if (!isCurrent()) { failed(); return; }
				if (!change("checking")) return;
				const history = await read();
				if (history && !stillRunning(history, turn)) change();
				else failed();
				return;
			}
			failed();
		} catch { failed(); }
	};
	return { shown, reconcile, request };
}

function Creator({ course, question, stops }: { course: string; question?: QuestionTarget; stops: ReturnType<typeof useInterludeStops> }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const c = w.state?.courses[course];
	const revision = w.state?.creator?.[course] ?? 0;
	const [thread, setThread] = useState<{ revision: number; turns: CreatorTurn[]; busy: boolean }>();
	const turns = thread?.turns ?? [];
	const draftKey = question ? JSON.stringify([course, question.messageId, question.toolCallId]) : undefined;
	const followUp = useSyncExternalStore(subscribeFollowUps, () => readFollowUp(draftKey), () => emptyFollowUp);
	const [creatorText, update] = useState(inProgress.get(course)?.text ?? "");
	const text = draftKey ? followUp.text : creatorText;
	const [pending, setPending] = useState(false);
	const [error, fail] = useState("");
	const box = useRef<HTMLTextAreaElement>(null);
	const tail = useRef<HTMLDivElement>(null);
	const readText = () => draftKey ? readFollowUp(draftKey).text : inProgress.get(course)?.text ?? "";
	const change = (s: string) => {
		if (draftKey) { writeFollowUp(draftKey, { ...readFollowUp(draftKey), text: s }); return; }
		update(s);
		if (!s) inProgress.delete(course);
		else if (inProgress.get(course)?.text !== s) inProgress.set(course, { text: s });
	};
	const owner = question?.messageId;
	const call = question?.toolCallId;
	const scope = useRef<symbol | null>(null), readSequence = useRef(0);
	const visibleRunning = useRef<string | undefined>(undefined);
	const stopStatusId = useId();
	const { reconcile } = stops;
	useLayoutEffect(() => {
		scope.current = Symbol();
		visibleRunning.current = undefined;
		return () => { scope.current = null; };
	}, [course, owner, call]);
	const readHistory = useCallback(async (panel: symbol, reportError = false) => {
		if (scope.current !== panel) return;
		const sequence = ++readSequence.current;
		const current = () => scope.current === panel && readSequence.current === sequence;
		try {
			const history = await workspaceRequest<CreatorTurn[]>({ action: "creator-read", course });
			if (!current()) return;
			const visible = history.filter(t => t.questionCallId === call && (!owner || owner === t.owner));
			const tail = visible.at(-1);
			visibleRunning.current = tail?.status === "running" ? tail.id : undefined;
			// The full history was read after the workspace snapshot. A fast
			// reply may already be complete when its first revision arrives.
			// Check the whole course, including turns hidden by this filter.
			setThread({ revision, turns: visible, busy: history.some(turn => turn.status === "running") });
			reconcile(course, history);
			return history;
		} catch (error) { if (reportError && current()) fail(errorText(error)); }
	}, [course, owner, call, reconcile, revision]);
	useEffect(() => {
		const panel = scope.current;
		if (panel) void readHistory(panel, true);
	}, [readHistory]);
	useEffect(() => { if (w.panel?.focus) box.current?.focus(); }, [course, w.panel?.focus]);
	const last = turns.at(-1);
	const running = last?.status === "running";
	const courseStop = stops.shown.get(course);
	const currentStop = courseStop?.turn === last?.id ? courseStop : undefined;
	const stopping = stopInFlight(courseStop);
	const stopBlocked = stopping || currentStop?.phase === "requested";
	const stopText = !running ? "" : currentStop?.phase === "sending" ? uiText("正在发送停止请求…")
		: currentStop?.phase === "checking" ? uiText("正在核对回复状态…")
		: currentStop?.phase === "requested" ? uiText("已请求停止，正在等待当前回复结束。")
		: currentStop?.phase === "failed" ? uiText("无法确认停止，请重试。")
		: stopping ? uiText("正在等待上一次停止请求…") : "";
	const stop = () => {
		const panel = scope.current;
		if (!panel || !last || !running || stopBlocked) return;
		void stops.request(course, last.id, () => scope.current === panel && visibleRunning.current === last.id, () => readHistory(panel));
	};
	const courseBusy = thread?.revision === revision ? thread.busy : w.state?.interludeRunning?.includes(course);
	const busy = running || stopping || pending || followUp.pending || courseBusy;
	const voice = useDictation({ destination: "explicit", disabled: running, enabled: !!question || !!c?.spaceId,
		append: s => change(joinDictation(readText(), s)) });
	useEffect(() => {
		if (last && tail.current) tail.current.scrollTop = tail.current.scrollHeight;
	}, [last]);
	if (!question && !c?.spaceId) return <button className="ds-button" onClick={() => w.manage(course)}>{uiText("先为本课指定工作区")}</button>;
	const request = !question ? backgroundRequest(c, text) : undefined;
	const side = !question && c && (chooseLane(c, text, true) === "learn" || !!request);
	const send = async () => {
		if (busy || (!text.trim() && !voice.active)) return;
		if (draftKey) {
			const current = readFollowUp(draftKey);
			if (current.pending) return;
			writeFollowUp(draftKey, { ...current, pending: true });
		} else setPending(true);
		let acceptedDraft: FollowUpDraft | undefined;
		fail("");
		try {
			await voice.finish();
			const submitted = draftKey ? readFollowUp(draftKey) : undefined;
			const submittedCreator = draftKey ? undefined : inProgress.get(course);
			const message = (submitted ?? submittedCreator)?.text;
			if (!message?.trim() || !box.current?.isConnected) return;
			const request = !question ? backgroundRequest(c, message) : undefined;
			const delegate = !question && c && (chooseLane(c, message, true) === "learn" || !!request);
			const result = question
				? await w.act({ action: "ask-teacher", course, text: message, ...question })
				: delegate
					? await w.act({ action: "delegate", course, kind: request?.kind ?? "work", request: message, fromConversation: true, handout: request?.handout }, uiText("已派发后台任务，原题保留"))
					: await w.act({ action: "creator", course, text: message });
			if (result) {
				if (submitted) acceptedDraft = submitted;
				// An edit and return to the same text still starts a new draft.
				else if (submittedCreator && inProgress.get(course) === submittedCreator) change("");
			}
		} catch (e) { fail(errorText(e)); }
		finally {
			if (draftKey) {
				const current = readFollowUp(draftKey);
				// Comparing the snapshot, not its text, preserves edits made
				// while sending, even when a learner types the same words again.
				writeFollowUp(draftKey, { text: current === acceptedDraft ? "" : current.text, pending: false });
			} else setPending(false);
		}
	};
	return <div className="ds-creator">
		<p>{question ? uiText("原题和草稿已保留。可以继续问老师，这里的消息不算作答。") : uiText("答题时可以暂时处理其他工作。原题和草稿留在左侧，关闭此栏即可继续。")}</p>
		<div ref={tail} className="ds-thread">
			{turns.map(t => <div key={t.id} className="ds-interlude" data-testid="dsh-interlude" data-status={t.status}>
				<b>{t.request}</b>
				{t.parts.map((p,i) => p.type === "thinking" ? <details key={i} open={t.status === "running"}><summary>{uiText("思考过程")}</summary><pre>{p.thinking}</pre></details>
					: <Streamdown key={i} isAnimating={t.status === "running"} components={{ img: () => null }}>{p.text}</Streamdown>)}
				{t.status === "running" && <small role="status">{question ? uiText("老师正在回复…") : uiText("主代理处理中…")}</small>}
				{t.status === "interrupted" && <p>{question ? uiText("回复已中断，原题仍保留。") : uiText("上一次请求中断，请检查工具记录和文件后再决定是否重做。")}</p>}
			</div>)}
		</div>
		{error && <p className="ds-error">{error}</p>}
		<p id={stopStatusId} role="status" aria-atomic="true" data-testid="dsh-stop-status"
			className={!stopText ? "sr-only" : currentStop?.phase === "failed" ? "ds-error" : undefined}>{stopText}</p>
		{!question && <div className="ds-row"><strong>{side ? uiText("交给后台助教") : uiText("主代理直接处理")}</strong><AccessControl course={course} /></div>}
		<textarea ref={box} aria-label={question ? uiText("问主老师") : uiText("临时工作要求")} data-testid={question ? "dsh-teacher-input" : "dsh-creator-input"}
			rows={3} placeholder={question ? uiText("例如，能给我一点提示吗？") : uiText("暂停讲课，一起改刚才的网页…")} value={text} maxLength={32000}
			onChange={e => change(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
		<div className="ds-row">
			<button className="ds-button" data-testid={question ? "dsh-resume-question" : undefined} onClick={() => w.show()}>{question ? uiText("继续答题") : uiText("回到原题")}</button>
			<DictationBar dictation={voice} disabled={busy} compact />
			{running ? <button type="button" className="ds-button aria-disabled:opacity-50" data-testid="dsh-stop-turn"
				aria-disabled={stopBlocked || undefined} aria-describedby={stopText ? stopStatusId : undefined} onClick={stop}>
				<Square size={12} aria-hidden />{uiText(currentStop?.phase === "failed" ? "重试停止" : "停止")}
			</button>
				: <button className="ds-button primary" data-testid={question ? "dsh-teacher-send" : "dsh-creator-send"} disabled={busy || (!text.trim() && !voice.active)} onClick={() => void send()}><ArrowUp size={15} />{side ? uiText("派发") : uiText("发送")}</button>}
		</div>
	</div>;
}
function Mastery() {
	const uiText = useUiText();
	const english = useUiLanguage() === "en";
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
	const practiceLabel = (outcome: keyof typeof PRACTICE_RESULTS) => {
		const label = PRACTICE_RESULTS[outcome];
		// Use panel-specific messages; the shared outcomes also appear on other surfaces.
		return english ? uiText("练习记录：" + label) : label;
	};
	const visible = rows?.filter(e => e.name.toLowerCase().includes(query.trim().toLowerCase()));
	return <>
		<div className="ds-row">
			<DshPicker value={w.graphSpace} label={uiText("掌握证据工作区")} onChange={w.setGraphSpace} options={[
				{ value: "", label: uiText("全部工作区") },
				...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
			]} /><button className="ds-button" onClick={() => reload(n => n + 1)}>{uiText("刷新")}</button>
		</div>
		<button className="ds-button" data-testid="dsh-mastery-retest" onClick={() => w.openRetest(w.graphSpace)}>{uiText("错题复测")} <ArrowUpRight size={14} /></button>
		<input className="ds-query" aria-label={uiText("搜索知识点")} value={query} onChange={e => filter(e.target.value)} placeholder={uiText("搜索知识点或课程")} />
		<p>{uiText("显示最近的作答与自评把握度。未关联到具体知识点的练习按课程列出。")}</p>
		{error && <p className="ds-error">{error}</p>}
		{!error && !visible?.length && <p>{visible ? uiText("暂无匹配的知识点或作答记录。") : uiText("读取中…")}</p>}
		{visible?.map(e => <section className="ds-evidence" data-testid="dsh-evidence" key={e.id}>
			<div className="ds-row"><h3>{e.name}</h3><small>{e.attempts.length ? e.id.startsWith("course/") ? uiText("课堂练习") : uiText("关联练习") : uiText("未测")}</small></div>
			{e.attempts.map((a,i) => <Hint key={i} label={uiText("打开对应课程")} side="left">
				<button className="ds-attempt" onClick={() => void open(a.course)}>
					{a.correct ? <Check size={15} /> : a.correct === null ? <CircleHelp size={15}/> : <X size={15} />}
					{a.practice ? practiceLabel(a.practice) : a.correct === null ? uiText("不会") : a.correct ? uiText("正确") : uiText("错误")}{a.confidence && <span>{uiText("自评")} {a.confidence}</span>}
					{a.weakEvidence && <span>{uiText("选项有提示，仅供参考")}</span>}
					<time>{new Date(a.time).toLocaleString(english ? "en" : "zh-CN", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })}</time><ArrowUpRight size={14} />
				</button>
			</Hint>)}
		</section>)}
	</>;
}

const panelTabs = ["tasks", "files", "tools", "mastery"] as const;

export function WorkspacePanel() {
	const uiText = useUiText();
	const w = useWorkspace();
	const layers = useOptionalInteractionLayers();
	const [width, resize] = useState(420);
	const stops = useInterludeStops();
	// Only the slot survives a close. Unmount editors, shortcuts, portal owners
	// and file readers immediately; never keep a live panel on the old route.
	const slot = useRef<HTMLDivElement>(null);
	const current = w?.current;
	const capturePanel = useCallback((node: HTMLElement | null) => {
		if (!node) return;
		const host = node.parentElement;
		return () => {
			if (!host || !node.isConnected) return;
			const scroll = node.querySelector(".ds-scroll");
			playExitGhost(node, "ds-panel-exit", 150);
			const ghost = host.querySelector(".ds-panel-exit");
			ghost?.removeAttribute("data-right-panel");
			const copy = ghost?.querySelector(".ds-scroll");
			if (copy && scroll) copy.scrollTop = scroll.scrollTop;
		};
	}, []);
	const visible = Boolean(w?.panel);
	const previousCourse = useRef(current);
	useLayoutEffect(() => {
		// StrictMode ref replay, rapid reopen or route switch: don't leave a
		// duplicate paint layer sitting behind the new course.
		if (visible || previousCourse.current !== current) slot.current?.querySelector(".ds-panel-exit")?.remove();
		previousCourse.current = current;
	}, [visible, current]);
	if (!w) return null;
	return <div ref={slot} className="ds-panel-slot" data-open={visible} inert={!visible} aria-hidden={!visible}
		style={{ "--ds-panel-width": `${width}px` } as React.CSSProperties}>
		{w.panel && <PanelBody w={w} panel={w.panel} capturePanel={capturePanel} resize={resize} stops={stops} uiText={uiText} layers={layers} />}
	</div>;
}

function PanelBody({ w, panel, capturePanel, resize, stops, uiText, layers }: {
	w: NonNullable<ReturnType<typeof useWorkspace>>;
	panel: Panel;
	capturePanel: React.RefCallback<HTMLElement>;
	resize: (width: number) => void;
	stops: ReturnType<typeof useInterludeStops>;
	uiText: ReturnType<typeof useUiText>;
	layers: ReturnType<typeof useOptionalInteractionLayers>;
}) {
	const gesture = useRef<{ pointer: number; host: HTMLElement; initial: string; width?: number; raf?: number } | null>(null);
	useLayoutEffect(() => () => {
		const active = gesture.current;
		if (!active) return;
		if (active.raf !== undefined) cancelAnimationFrame(active.raf);
		active.host.style.setProperty("--ds-panel-width", active.initial);
		delete active.host.dataset.resizing;
		gesture.current = null;
	}, []);
	const endResize = (event: React.PointerEvent) => {
		const active = gesture.current;
		if (!active || active.pointer !== event.pointerId) return;
		if (active.raf !== undefined) cancelAnimationFrame(active.raf);
		if (active.width !== undefined) {
			active.host.style.setProperty("--ds-panel-width", `${active.width}px`);
			resize(active.width);
		}
		delete active.host.dataset.resizing;
		gesture.current = null;
	};
	const { course, tab } = panel;
	const selected = panelTabs.findIndex(value => value === tab);
	const Icon = tabs[tab].icon;
	const session = course || w.current;
	const traces = session && w.state?.traces[session] || [];
	const jump = (v: Exclude<Panel["tab"], "question">) => w.show({ tab: v, course: session });
	return <aside ref={capturePanel} aria-label={uiText(tabs[tab].name)} className="ds ds-panel" data-testid="dsh-panel"
		data-right-panel={tab === "question" ? "" : undefined} onKeyDown={event => {
			if (tab !== "question" || event.key !== "Escape" || event.defaultPrevented ||
				event.nativeEvent.isComposing || layers?.isEscapeOwned(event)) return;
			event.preventDefault();
			event.stopPropagation();
			layers?.claimEscape(event);
			if (isDictationActive()) window.dispatchEvent(new CustomEvent("lh:kbd-cancel-dictation"));
			else w.show();
		}}>
		<div className="ds-grip" role="separator" aria-label={uiText("调整右栏宽度")} aria-orientation="vertical" onPointerDown={e => {
			const host = e.currentTarget.closest<HTMLElement>(".ds-panel-slot");
			if (!host || gesture.current || e.button !== 0) return;
			e.currentTarget.setPointerCapture(e.pointerId);
			host.dataset.resizing = "true";
			gesture.current = { pointer: e.pointerId, host, initial: host.style.getPropertyValue("--ds-panel-width") };
		}} onPointerMove={e => {
			const active = gesture.current;
			if (!active || active.pointer !== e.pointerId) return;
			active.width = Math.min(window.innerWidth * .62, Math.max(330, window.innerWidth - e.clientX));
			active.raf ??= requestAnimationFrame(() => {
				active.raf = undefined;
				active.host.style.setProperty("--ds-panel-width", `${active.width}px`);
			});
		}} onPointerUp={endResize} onPointerCancel={endResize} onLostPointerCapture={endResize} />
		<header className="ds-head"><Icon size={17} /><h2>{uiText(tabs[tab].name)}</h2>
			<Hint label={uiText("关闭右栏")} binding={tab === "question" ? "escape" : undefined} side="left">
				<button className="ds-icon" onClick={event => {
					const opener = w.panel?.tab === "mastery" ? w.panel.returnFocus : undefined;
					if (opener && event.currentTarget.ownerDocument.activeElement === event.currentTarget &&
						isInteractionScopeEligible(opener, layers)) opener.focus({ preventScroll: true });
					w.show();
				}} aria-label={uiText("关闭右栏")} data-testid="dsh-close-panel"><X size={18} /></button>
			</Hint>
		</header>
		{session && tab !== "question" && <nav>
			{selected >= 0 && <span className="ds-tab-pill" aria-hidden="true" style={{ transform: `translate3d(${selected * 100}%, 0, 0)` }} />}
			{panelTabs.map(v => <button key={v} onClick={() => jump(v)} aria-pressed={tab === v}>{uiText(tabs[v].name)}</button>)}
		</nav>}
		<div className="ds-scroll">
			<div key={tab} className="lh-panel-enter min-h-full">
			{tab === "tasks" && <Tasks course={course} />}
			{tab === "mastery" && <Mastery />}
			{course && tab === "files" && <Files key={course} course={course} />}
			{course && tab === "create" && <Creator key={course} course={course} stops={stops} />}
			{panel.tab === "question" && <Creator key={JSON.stringify([course, panel.question])} course={panel.course} question={panel.question} stops={stops} />}
			{course && tab === "tools" && <>
				<div className="ds-row"><strong>{uiText("当前会话")}</strong><AccessControl course={course} /></div>
				<button className="ds-button" onClick={() => w.permissionCommand("/permission", course)}>{uiText("查看沙箱和审批规则 · /permission")}</button>
				{w.state?.approvals.filter(a => !a.task && a.sessionId === course).map(a => <Approval key={a.requestId} approval={a} />)}
				{!traces.length && <p>{uiText("本次打开应用后，主讲使用的工具和执行结果会出现在这里。")}</p>}
				<Traces traces={traces} />
				<button className="ds-button" onClick={() => jump("create")}><Sparkles size={15} />{uiText("查看临时工作记录")}</button>
			</>}
			</div>
		</div>
	</aside>;
}
