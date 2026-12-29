"use client";
import { useUiText } from "../ui-language";
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, LoaderCircle } from "lucide-react";
import { HostDialog, playExitGhost } from "@/components/host-dialog";
import { moveDrafts } from "./file-drafts";
import { DepartingAnswers } from "./departing-answers";
import { CopyTextButton } from "./diagnostic-copy";
import { notifySettingsSaved } from "@/components/settings-signal";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { ACCESS_NAMES, isAccess, movedPath, type AccessLevel, type DshMode, type LearningSpace, type WorkspaceView } from "@/src/core";
import { Hint } from "@/components/ui/hint";

// Dictation imports the settings dialog, which imports this workspace.
// Keep that cycle out of the first server render. The native window is
// opened by an explicit user action after hydration.
const NativeDictation = lazy(() => import("./native-dictation").then(module => ({ default: module.NativeDictation })));
const RetestDialog = lazy(() => import("./retest").then(module => ({ default: module.RetestDialog })));
export const isDsh = process.env.LH_RELEASE_PREFIX === "dsh-";
export type QuestionTarget = { messageId: string; toolCallId: string };
export type Panel = { course?: string; path?: string; task?: string; focus?: boolean } & (
	| { tab: "files"; heading?: string }
	| { tab: "tasks" | "tools" | "create" }
	| { tab: "mastery"; returnFocus?: HTMLButtonElement }
	| { tab: "question"; course: string; question: QuestionTarget }
);
export type Birth = { mode?: DshMode; permission?: AccessLevel; space?: string | null; confirmed?: boolean };
type Payload = Record<string, unknown>;
type Feedback = { text: string; error: boolean; course?: string };
type EntryRefusal = { course: string; space: string; text: string };
type CheckResult = "ready" | "partial" | "failed";
type FileCheck = { roots: string; status: "checking" | CheckResult; revision: number };
type RetestReceipt = { unavailable: number; pendingRetests?: Record<string, number>; unavailableRetests?: string[]; retiredRetests?: string[] };
// Zero is an acknowledgement. An unreadable journal has no trustworthy count.
type RetestSync = Record<string, number | "unavailable" | "unknown" | "removed">;
function reconcileRetests(old: RetestSync, result: RetestReceipt, saved: ReadonlySet<string>) {
	const next: RetestSync = { ...result.pendingRetests };
	for (const course of result.unavailableRetests ?? []) next[course] = "unavailable";
	for (const course of result.retiredRetests ?? []) next[course] = "removed";
	// Older partial responses cannot identify the affected courses. Keep known
	// pending work until the server supplies a definitive receipt.
	const complete = result.pendingRetests && (!result.unavailable || result.unavailableRetests !== undefined);
	for (const [course, status] of Object.entries(old)) {
		// A deleted or restored source cannot acknowledge the previous session's answer.
		if (next[course] === "removed" || (status === "removed" && complete)) continue;
		if (saved.has(course)) next[course] = status;
		else if (!Object.hasOwn(next, course)) next[course] = complete ? 0 : status === 0 ? "unknown" : status;
	}
	return JSON.stringify(next) === JSON.stringify(old) ? old : next;
}
type Workspace = {
	departures: DepartingAnswers;
	state?: WorkspaceView & { answerDrafts?: boolean }; space?: LearningSpace; current?: string;
	sharedVersions?: Record<string, string>;
	verifyFiles?: () => Promise<CheckResult>;
	fileCheck?: FileCheck;
	retestSync: RetestSync;
	reportRetestSync: (course: string, count: number) => void;
	draft: Birth; setDraft: (v: Birth) => void;
	reload: () => Promise<void>; pick: () => Promise<string | undefined>;
	openFolder: (space: string, at?: string) => void;
	openNative: () => void;
	openRetest: (space: string, goal?: string) => void;
	native?: { space?: string; close: () => void; failed: () => void };
	permissionCommand: (text: string, course?: string) => boolean;
	attachReference: (owner: string, append: (path: string) => boolean) => () => void;
	reference: (course: string, path: string) => void;
	act: <T = { ok: boolean }>(payload: Payload, message?: string) => Promise<T | undefined>;
	notice: (text: string, error?: boolean) => void;
	panel?: Panel; show: (panel?: Panel) => void; closePanelIfCurrent: (expected: Panel) => void;
	library?: string; manage: (course?: string) => void;
	graphSpace: string; setGraphSpace: (space: string) => void;
};
const Context = createContext<Workspace | null>(null);
export const useWorkspace = () => useContext(Context);
export const errorText = (e: unknown) => e instanceof Error ? e.message : "工作区暂不可用";
export async function workspaceRequest<T>(payload?: Payload, signal?: AbortSignal): Promise<T> {
	const res = await fetch("/api/dsh-workspace", {
		cache: "no-store", signal: signal ?? AbortSignal.timeout(30000),
		...(payload && { method: "POST", headers: { "Content-Type": "application/json", "X-LH-Workspace": "1" }, body: JSON.stringify(payload) }),
	});
	const data = await res.json();
	if (!res.ok) throw new Error(data?.error || "工作区暂不可用");
	return data as T;
}
export function WorkspaceProvider({ children }: { children: ReactNode }) {
	return isDsh ? <Desktop>{children}</Desktop> : children;
}
function Desktop({ children }: { children: ReactNode }) {
	const uiText = useUiText();
	const pathname = usePathname();
	const current = /^\/chat\/(?!new$)([a-zA-Z0-9_-]+)$/u.exec(pathname)?.[1];
	const [state, setState] = useState<WorkspaceView & { classroomSync?: boolean }>();
	const [sharedVersions, setSharedVersions] = useState<Record<string, string>>({});
	const [retestSync, setRetestSync] = useState<RetestSync>({});
	const savedDuringPoll = useRef(new Set<string>());
	const reportRetestSync = useCallback((course: string, count: number) => {
		savedDuringPoll.current.add(course);
		setRetestSync(old => old[course] === count || old[course] === "removed" ? old : { ...old, [course]: count });
	}, []);
	const [panel, show] = useState<Panel>();
	const closePanelIfCurrent = useCallback((expected: Panel) => {
		show(current => current === expected ? undefined : current);
	}, []);
	const [library, manage] = useState<string>();
	const [retest, setRetest] = useState<{ space: string; goal?: string }>();
	const [entryRefusal, setEntryRefusal] = useState<EntryRefusal>();
	const entryVisit = useRef({ pathname, live: false });
	// A return to the same URL is a different visit. Keep this visit in
	// Strict Mode's effect replay so the existing one attempt can still report.
	useLayoutEffect(() => {
		if (entryVisit.current.pathname !== pathname) entryVisit.current = { pathname, live: false };
		const visit = entryVisit.current;
		visit.live = true;
		return () => { visit.live = false; };
	}, [pathname]);
	const [native, setNative] = useState<{ space?: string }>();
	const [access, setAccess] = useState<{ course?: string; requested?: AccessLevel }>();
	const composer = useRef<{ owner: string; append: (path: string) => boolean } | undefined>(undefined);
	const attachReference = useCallback((owner: string, append: (path: string) => boolean) => {
		const target = { owner, append };
		composer.current = target;
		return () => { if (composer.current === target) composer.current = undefined; };
	}, []);
	const [graphSpace, setGraphSpace] = useState("");
	const [draft, setDraft] = useState<Birth>({});
	const captureFeedback = useCallback((node: HTMLDivElement | null) => {
		if (!node) return;
		node.parentElement?.querySelector(":scope > .ds-feedback-exit")?.remove();
		return () => playExitGhost(node, "ds-feedback-exit", 130);
	}, []);
	const [feedback, setFeedback] = useState<Feedback>();
	const [departures] = useState(() => new DepartingAnswers());
	const unsaved = useSyncExternalStore(departures.subscribe, departures.read, departures.read);
	const [loadError, setLoadError] = useState("");
	const version = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const notice = useCallback((text: string, error = false) => setFeedback({ text, error }), []);
	const reload = useCallback(async () => {
		const next = ++version.current;
		try {
			const value = await workspaceRequest<WorkspaceView>();
			if (next === version.current) { setState(value); setLoadError(""); }
		} catch (e) { if (next === version.current) setLoadError(errorText(e)); }
	}, []);
	const schedule = useCallback(() => {
		if (!timer.current) timer.current = setTimeout(() => { timer.current = null; void reload(); }, 90);
	}, [reload]);
	useServerEvent("workspace-changed", event => {
		schedule();
		if (event.catalog) notifySettingsSaved("keys");
		const move = event.folderChange;
		if (move) {
			moveDrafts(move);
			show(p => {
				if (p?.tab !== "files" || p.course !== move.course || !p.path) return p;
				const next = movedPath(p.path, move);
				return next === p.path ? p : { ...p, path: next };
			});
		}
		if (event.assistantReportsFor && event.assistantReportsFor === current && !loadError) {
			const text = uiText("助教摘要已随本课消息发送");
			setFeedback(previous => previous?.error ? previous : { text, error: false, course: current });
		}
	});
	useServerEvent("chats-changed", schedule);
	useServerEvent("turn-started", schedule);
	useServerEvent("turn-settled", schedule);
	useServerResync(schedule);
	const [fileCheck, setFileCheck] = useState<FileCheck>();
	const verify = useRef<Workspace["verifyFiles"]>(undefined);
	const verifyFiles = useCallback(() => verify.current?.() ?? Promise.resolve("failed" as const), []);
	// Reconcile on opening a workspace, on return from DSH, and during
	// side-by-side use. Never reset a selected course, prompt or draft.
	const roots = state?.classroomSync && state.spaces.map(s => [s.id, s.root, s.output].join("\0")).join("\n");
	// Verification belongs to the workspace, including while its library
	// is closed. A return to a previous root requires a fresh check.
	if (fileCheck && fileCheck.roots !== roots) setFileCheck(undefined);
	useEffect(() => {
		if (!roots) return;
		const controller = new AbortController();
		type Check = Promise<CheckResult>;
		let pending: Check | undefined;
		let manual: Check | undefined;
		async function refresh(full: boolean): Check {
			if (controller.signal.aborted) return "failed";
			const saved = savedDuringPoll.current = new Set<string>();
			try {
				const result = await workspaceRequest<RetestReceipt & { versions: Record<string, string>; added: number }>(
					{ action: "sync-courses", ...(full && { verifyFiles: true }) }, controller.signal);
				if (controller.signal.aborted || !result.versions) return "failed";
				// A concurrent save supersedes this receipt only for its own course.
				const newer = new Set(saved);
				setRetestSync(old => reconcileRetests(old, result, newer));
				setSharedVersions(old => {
					const next = result.unavailable ? { ...old, ...result.versions } : result.versions;
					return JSON.stringify(old) === JSON.stringify(next) ? old : next;
				});
				if (result.added) schedule();
				return result.unavailable ? "partial" : "ready";
			} catch { return "failed"; }
		}
		// A manual verification requested during a poll must run after
		// it, even when the poll found no metadata changes.
		verify.current = () => manual ??= (async () => {
			setFileCheck(old => ({ roots, status: "checking", revision: old?.revision ?? 0 }));
			await pending;
			const status = await refresh(true);
			if (!controller.signal.aborted) {
				setFileCheck(old => ({ roots, status, revision: (old?.revision ?? 0) + Number(status !== "failed") }));
			}
			return status;
		})().finally(() => { manual = undefined; });
		function sync() {
			if (pending || manual || document.hidden || controller.signal.aborted) return;
			pending = refresh(false).finally(() => { pending = undefined; });
		}
		sync();
		const timer = window.setInterval(sync, 12000);
		document.addEventListener("visibilitychange", sync);
		window.addEventListener("focus", sync);
		return () => {
			verify.current = undefined;
			controller.abort();
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", sync);
			window.removeEventListener("focus", sync);
		};
	}, [roots, schedule]);
	useEffect(() => {
		void reload();
		window.addEventListener("focus", schedule);
		document.documentElement.dataset.dshDesktop = "true";
		return () => {
			window.removeEventListener("focus", schedule);
			if (timer.current) clearTimeout(timer.current);
			timer.current = null;
			delete document.documentElement.dataset.dshDesktop;
		};
	}, [reload, schedule]);
	useEffect(() => {
		setDraft(previous => Object.keys(previous).length ? {} : previous);
		setAccess(undefined);
		setFeedback(previous => previous?.course && previous.course !== current ? undefined : previous);
		show(p => p && (p.tab === "mastery" || (p.tab === "tasks" && !p.course) || p.course === current) ? p : undefined);
	}, [pathname, current]);
	useEffect(() => {
		if (!feedback) return;
		const t = setTimeout(() => setFeedback(undefined), feedback.error ? 9000 : 3500);
		return () => clearTimeout(t);
	}, [feedback]);
	const entryRecovery = entryRefusal && current && state && current === entryRefusal.course
		&& state.active !== entryRefusal.space && state.courses[current]?.spaceId === entryRefusal.space
		&& state.spaces.some(s => s.id === entryRefusal.space) ? entryRefusal : undefined;
	useEffect(() => {
		if (entryRefusal && !entryRecovery) setEntryRefusal(previous => previous === entryRefusal ? undefined : previous);
	}, [entryRefusal, entryRecovery]);
	const showEntryRecovery = entryRecovery && !feedback && !loadError ? entryRecovery : undefined;
	const act = useCallback(async <T,>(payload: Payload, message?: string, onFailure?: (text: string) => void) => {
		try {
			const result = await workspaceRequest<T>(payload);
			await reload();
			if (message) notice(message);
			return result;
		} catch (e) {
			const text = errorText(e);
			if (onFailure) onFailure(text);
			else notice(text, true);
		}
	}, [notice, reload]);
	// A history jump or desktop deep link can open a course from a different
	// folder. Activate its pinned folder once on entry. A later manual switch
	// is allowed to navigate away without being undone by the refresh event.
	const visited = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!current) { visited.current = undefined; return; }
		if (!state || visited.current === current) return;
		const prefs = state.courses[current];
		if (!prefs) return;
		visited.current = current;
		if (prefs.spaceId === state.active) return;
		const space = prefs.spaceId ?? null;
		const payload = { action: "switch", space };
		if (!space || !state.spaces.some(s => s.id === space)) { void act(payload); return; }
		const visit = entryVisit.current;
		void act(payload, undefined, text => {
			if (visit.live && entryVisit.current === visit) setEntryRefusal({ course: current, space, text });
		});
	}, [current, state, act]);
	const pick = useCallback(async () => {
		try {
			if (!window.lh?.selectWorkspace) throw new Error(uiText("请从桌面版选择文件夹。"));
			const id = await window.lh.selectWorkspace();
			if (!id) return;
			await reload();
			return id;
		} catch (e) { notice(errorText(e), true); }
	}, [notice, reload]);
	const openFolder = useCallback((space: string, at = "") => {
		if (!window.lh?.openWorkspaceFolder) { notice(uiText("请从桌面版打开文件夹。"), true); return; }
		void window.lh.openWorkspaceFolder(space, at).catch(e => notice(errorText(e), true));
	}, [notice]);
	const closeNative = useCallback(() => { setNative(undefined); schedule(); }, [schedule]);
	const nativeFailed = useCallback(() => {
		closeNative();
		notice(uiText("无法打开 DSH 工作区，请检查所选文件夹和运行时。"), true);
	}, [closeNative, notice]);
	const reference = useCallback((course: string, path: string) => {
		if (current !== course || composer.current?.owner !== course || !composer.current.append(path)) {
			notice(uiText("当前是答题或追问状态，请在对话输入框可用时引用文件。"), true);
		}
	}, [current, notice, uiText]);
	const permissionCommand = useCallback((text: string, course?: string) => {
		const match = /^\/permission(?:\s+(.+))?$/iu.exec(text.trim());
		if (!match) return false;
		const asked = match[1]?.trim();
		const requested = isAccess(asked) ? asked : (Object.keys(ACCESS_NAMES) as AccessLevel[]).find(key => ACCESS_NAMES[key] === asked);
		if (asked && !requested) notice(uiText("可用权限为仅查看、工作区内修改、完全权限。"), true);
		else if (!state) notice(uiText("正在加载 DSH 权限，请稍后重试。"), true);
		else setAccess({ course, requested });
		return true;
	}, [notice, state, uiText]);
	const openNative = useCallback(() => {
		if (!window.lh?.openDshNative) { notice(uiText("请从桌面版打开 DSH 工作区。"), true); return; }
		setNative({ space: state?.active });
	}, [notice, state?.active, uiText]);
	const openRetest = useCallback((space: string, goal?: string) => setRetest({ space, goal }), []);
	const activeSpace = useMemo(() => state?.spaces.find(s => s.id === state.active), [state]);
	// Do not paint the previous lesson's side conversation while the
	// navigation effect is still closing its panel.
	const visiblePanel = (panel?.tab === "question" || panel?.tab === "create") && panel.course !== current ? undefined : panel;
	const nativeHandle = useMemo(
		() => (native ? { space: native.space, close: closeNative, failed: nativeFailed } : undefined),
		[native, closeNative, nativeFailed],
	);
	const contextValue = useMemo<Workspace>(() => ({
		state, space: activeSpace, current, sharedVersions, retestSync, reportRetestSync, departures,
		verifyFiles: roots ? verifyFiles : undefined, fileCheck,
		reload, act, notice, pick, openFolder, openNative, show, closePanelIfCurrent, library, manage, draft, setDraft, graphSpace, setGraphSpace,
		panel: visiblePanel,
		permissionCommand, attachReference, reference, openRetest,
		native: nativeHandle,
	}), [
		state, activeSpace, current, sharedVersions, retestSync, reportRetestSync, roots, verifyFiles, fileCheck, departures,
		reload, act, notice, pick, openFolder, openNative, closePanelIfCurrent, library, draft, graphSpace,
		visiblePanel, permissionCommand, attachReference, reference, openRetest, nativeHandle,
	]);
	return <Context.Provider value={contextValue}>
		{children}
		{retest !== undefined && state && <Suspense fallback={null}>
			<RetestDialog initialSpace={retest.space} initialGoal={retest.goal} close={() => setRetest(undefined)} />
		</Suspense>}
		{access && state && <Permissions {...access} state={state} close={() => setAccess(undefined)} />}
		{unsaved ? <AnswerRecovery save={unsaved} departures={departures} />
			: (feedback || loadError || showEntryRecovery) && <div ref={captureFeedback} className="ds ds-feedback" data-warning={!!(feedback?.error || loadError || showEntryRecovery)} role={feedback?.error || loadError || showEntryRecovery ? "alert" : "status"}>
			{showEntryRecovery ? <>
				<span>{uiText("未能确认切换到本课工作区。侧栏还没有显示本课的工作区。可在全局课程里重新打开本课。")} {showEntryRecovery.text}</span>
				<button type="button" className="ds-button shrink-0 self-start" data-testid="dsh-entry-recovery" onClick={() => manage("*")}>{uiText("打开全局课程")}</button>
			</> : feedback?.text || loadError}
			{loadError && <button onClick={() => void reload()}>{uiText("重试")}</button>}
			{(feedback || showEntryRecovery) && <Hint label={uiText("关闭提示")} side="top">
				<button aria-label={uiText("关闭提示")} onClick={() => showEntryRecovery ? setEntryRefusal(undefined) : setFeedback(undefined)}>×</button>
			</Hint>}
		</div>}
	</Context.Provider>;
}
type FailedSave = NonNullable<ReturnType<DepartingAnswers["read"]>>;
function AnswerRecovery({ save, departures }: { save: FailedSave; departures: DepartingAnswers }) {
	const t = useUiText();
	const [expanded, expand] = useState<FailedSave>();
	const [retrying, retry] = useState<FailedSave>();
	const open = expanded === save;
	const { card, value } = save;
	const selection = value.picks.map(i => (i < 26 ? String.fromCharCode(65 + i) : i + 1) + ". " + card.options[i]).join("\n");
	const answer = [card.context, card.stem,
		value.dontKnow ? t("我还不会") : selection || value.text || t("未作答"),
		value.thinking, card.confidence && t("把握度") + " " + value.confidence + "%",
	].filter(Boolean).join("\n");
	return <div className="ds ds-feedback w-max max-h-[65dvh] flex-col overflow-auto" data-warning="true">
		<div className="flex flex-wrap items-center gap-2">
			<span role="alert">{t("上一课的回答还没保存。退出前请重试或回到原题核对。")}</span>
			<button type="button" className="ds-button" disabled={retrying === save} onClick={async () => {
				retry(save);
				try { await departures.retry(); } finally { retry(undefined); }
			}}>{t("重试同步")}</button>
			<Link className="ds-button" prefetch={false} href={`/chat/${save.course}`}>{t("回到原题")}</Link>
			<button type="button" className="ds-button" aria-expanded={open} onClick={() => expand(open ? undefined : save)}>
				{open ? t("收起") : t("查看草稿")}
			</button>
		</div>
		{open && <div className="space-y-2 text-[var(--ds-ink)]">
			<p className="max-h-[26dvh] max-w-prose select-text overflow-auto whitespace-pre-wrap wrap-anywhere">{answer}</p>
			<p>{t("原题无法打开时，请先将草稿另存到安全位置。确认后将停止重试。")}</p>
			<div className="flex flex-wrap gap-2">
				<CopyTextButton text={answer} label={t("复制草稿")} />
				<button type="button" className="ds-button" disabled={retrying === save}
					onClick={() => departures.savedElsewhere(save)}>{t("我已另行保存")}</button>
			</div>
		</div>}
	</div>;
}
function Permissions({ course, requested, state, close }: {
	course?: string; requested?: AccessLevel; state: WorkspaceView; close: () => void;
}) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const current = (course ? state.courses[course]?.permission : w.draft.permission) ?? state.defaultPermission;
	const [level, choose] = useState(requested ?? current);
	const [saving, pending] = useState(false);
	const choices = state.permissions.filter(o => isAccess(o.value));
	const save = async () => {
		if (saving) return;
		if (level === current) { close(); return; }
		if (!askAccess(level)) return;
		const value = { permission: level, confirmed: level === "danger-full-access" };
		if (!course) { w.setDraft({ ...w.draft, ...value }); close(); return; }
		pending(true);
		if (await w.act({ action: "course", course, ...value }, uiText("本课权限已更新"))) close();
		pending(false);
	};
	return <HostDialog open aria-label={uiText("本课权限")} onClose={close}
		backdropProps={{ className: "ds-access-backdrop" }} frame={<div className="ds ds-permissions settings-dialog-pop" data-testid="dsh-permissions" />}>
		<h2>{uiText("本课权限")}</h2>
		<p>{uiText("只影响这节课接下来的操作。已派发的助教任务仍使用原权限。")}</p>
		{choices.map(o => <label key={o.value} data-selected={level === o.value}>
			<input type="radio" name="permission" value={o.value} checked={level === o.value} onChange={() => choose(o.value as AccessLevel)} />
			<span><strong>{uiText(ACCESS_NAMES[o.value as AccessLevel])}</strong>{current === o.value && <small>{uiText("当前")}</small>}
				{o.description && <p>{o.description}</p>}
				<small>{uiText("沙箱")} {o.sandbox} {uiText("· 审批")} {o.approval}</small>
			</span>
		</label>)}
		<div className="ds-row"><button className="ds-button" disabled={saving} onClick={close}>{uiText("取消")}</button>
			<button className="ds-button primary" disabled={saving || !choices.some(o => o.value === level)} onClick={() => void save()}>{uiText("确定")}</button></div>
	</HostDialog>;
}

// The recording controls use the same settings host as the classroom.
export function NativeWorkspaceLayer() {
	const native = useWorkspace()?.native;
	return native ? <NativeWorkspace {...native} /> : null;
}

function NativeWorkspace({ space, close, failed }: NonNullable<Workspace["native"]>) {
	const uiText = useUiText();
	const [loading, setLoading] = useState(true);
	useEffect(() => {
		let active = true;
		const bridge = window.lh!;
		const remove = bridge.onDshNativeClosed?.(() => { if (active) failed(); });
		void bridge.openDshNative!(space).then(ok => {
			if (!active) return;
			if (ok) setLoading(false);
			else failed();
		}, () => { if (active) failed(); });
		return () => {
			active = false;
			remove?.();
			void bridge.hideDshNative?.().catch(() => {});
		};
	}, [close, failed, space]);
	return <HostDialog open aria-label={uiText("DSH 工作区")} onClose={close} frame={<div className="ds ds-native" />}>
		<header>
			<button data-testid="dsh-back" onClick={close}><ArrowLeft size={17} />{uiText("返回课堂")}</button>
			<strong>{uiText("DSH 工作区")}</strong><span>{uiText("原生对话单独保存")}</span>
			{!loading && <Suspense fallback={null}><NativeDictation close={close} /></Suspense>}
		</header>
		{loading && <div role="status"><LoaderCircle aria-hidden="true" className="ds-native-wait-icon" size={19} />{uiText("正在启动 DSH…")}</div>}
	</HostDialog>;
}

export function askAccess(value: string) {
	return value !== "danger-full-access" || window.confirm("完全权限允许 DSH 在工作区之外读写和执行命令，可能无需再次确认。确认启用？");
}
