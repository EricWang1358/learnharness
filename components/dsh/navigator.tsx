"use client";
import { DshPicker } from "./picker";
import { useUiLanguage, useUiText } from "../ui-language";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowUpRight, Bot, CirclePlus, FolderOpen, FolderPlus, Grid2X2, LibraryBig, ListChecks, Network, Search, PanelsTopLeft, X } from "lucide-react";
import type { ChatListItem, LegacyCourse } from "@/src/core";
import { HostDialog } from "@/components/host-dialog";
import { useInteractionLayers } from "@/components/interaction-layers";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";
import { Hint } from "@/components/ui/hint";
import { LearningHeatmap } from "./learning-heatmap.jsx";
import { ClassroomSearch } from "./classroom-search.jsx";
import { retestSource } from "./retest-problem";

export function WorkspaceNav() {
	const uiText = useUiText();
	const w = useWorkspace();
	const router = useRouter();
	const [chart, setChart] = useState(false);
	const layers = useInteractionLayers();
	if (!w) return null;
	const newSpace = async (id?: string) => {
		if (id === w.state?.active) return;
		const ok = id === "+" ? await w.pick() : await w.act({ action: "switch", space: id || null });
		if (ok && w.current) router.push("/chat/new");
	};
	return <div className="ds ds-nav">
		<div className="ds-row">
			<DshPicker variant="compact" className="ds-space" title={uiText("切换工作区")} description={w.space?.root ?? uiText("选择工作区")}
				value={w.space?.id ?? ""} testId="dsh-space" label={uiText("切换工作区")} onChange={newSpace}
				options={[
					{ value: "", label: uiText("待归入工作区") },
					...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
					{ value: "+", label: uiText("＋ 打开本机文件夹") },
				]}>
				<FolderOpen size={17} /><span>{w.space?.name ?? (w.state?.spaces.length ? uiText("待归入工作区") : uiText("选择工作区"))}</span>
			</DshPicker>
			<Hint label={uiText("打开本机文件夹")} side="bottom">
				<button aria-label={uiText("打开本机工作区")} data-testid="dsh-add-space" className="ds-icon" onClick={() => void newSpace("+")}><FolderPlus size={17} /></button>
			</Hint>
		</div>
		{w.space && <Hint label={uiText("打开")} description={w.space.root} side="bottom">
			<button className="ds-path" onClick={() => w.openFolder(w.space!.id)}>{w.space.root}</button>
		</Hint>}
		<button className="ds-navitem" data-testid="dsh-library" onClick={() => w.manage("*")}><LibraryBig size={16} /><span className="truncate">{uiText("全局课程")}</span></button>
		<button className="ds-navitem" data-testid="dsh-graph" onClick={() => router.push("/")}><Network size={16} /><span className="truncate">{uiText("学习图谱")}</span></button>
		<button className="ds-navitem" data-testid="dsh-heatmap" disabled={!w.state} onClick={() => setChart(true)}><Grid2X2 size={16} /><span className="truncate">{uiText("学习热力图")}</span></button>
		{chart && w.state && <HostDialog open aria-label={uiText("学习热力图")} onClose={() => { setChart(false); return "closed"; }}
			backdropProps={{ className: "ds-shade" }} frame={<div className="hm-window" onKeyDown={event => {
				// Main reserves native Tab. Include the SVG date cursor as well as HTML controls.
				if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
				const frame = event.currentTarget;
				if (!layers.getTopLayer()?.rootRef.current?.contains(frame)) return;
				const fields = Array.from(frame.querySelectorAll<HTMLElement | SVGSVGElement>("button:enabled, select:enabled, [tabindex]"))
					.filter(el => el.tabIndex >= 0 && el.getClientRects().length);
				if (!fields.length) return;
				event.preventDefault();
				event.stopPropagation();
				const index = fields.findIndex(el => el === event.target);
				const next = index < 0 ? (event.shiftKey ? -1 : 0) : index + (event.shiftKey ? -1 : 1);
				fields[(next + fields.length) % fields.length]?.focus();
			}} />}>
			<LearningHeatmap spaces={w.state.spaces.map((s, _, list) => ({ id: s.id, key: s.id + "\0" + s.root,
				name: s.name === "全部工作区" || list.some(other => other.id !== s.id && other.name === s.name) ? s.root : s.name }))}
				current={w.space?.id} theme={document.documentElement.classList.contains("light") ? "light" : "dark"}
				close={() => setChart(false)} read={(s: { id: string } | null, signal: AbortSignal) =>
					workspaceRequest(s ? { action: "learning-heatmap", space: s.id } : { action: "learning-heatmap-all" }, signal)} />
		</HostDialog>}
		<button className="ds-navitem" data-testid="dsh-retest" disabled={!w.state} onClick={() => w.openRetest(w.state?.active ?? "")}><ListChecks size={16} /><span className="truncate">{uiText("错题复测")}</span></button>
	</div>;
}

export function WorkspaceFooter() {
	const uiText = useUiText();
	const w = useWorkspace();
	if (!w) return null;
	const urgent = (w.state?.approvals.length ?? 0) + (w.state?.tasks.filter(t => ["approval","conflict","review","failed"].includes(t.status)).length ?? 0);
	const active = w.state?.tasks.filter(t => t.status === "queued" || t.status === "running").length ?? 0;
	return <div className="ds ds-nav ds-bottom">
		<button className="ds-navitem" data-testid="dsh-all-tasks" onClick={() => w.show({ tab: "tasks" })}>
			<Bot size={17} />{uiText("助教任务")}{urgent ? <em>{urgent} {uiText("待处理")}</em> : active ? <em>{active} {uiText("进行中")}</em> : null}
		</button>
		<Hint label={uiText("DSH 工作区")} description={uiText("使用原生 DSH 对话和工具，随时返回课堂")} side="right">
			<button className="ds-navitem" data-testid="dsh-native" disabled={!w.state} onClick={w.openNative}>
				<PanelsTopLeft size={16} />{uiText("DSH 工作区")}
			</button>
		</Hint>
	</div>;
}

export function CourseLibrary() {
	const w = useWorkspace();
	return w?.library ? <Library key={w.library} selected={w.library} /> : null;
}

type CurrentCourse = Pick<ChatListItem, "id" | "title" | "updatedAt">;
type LegacyPreview = LegacyCourse & { excerpt?: string };
type CoursePick = { id: string; kind: "current" | "legacy" };
type PreviewControl = "title" | "icon";
type LegacyView = { course?: LegacyPreview; opener: { id: string; control: PreviewControl } };
type Row = { id: string; title: string; origin?: LegacyCourse; path?: string; space?: string; updated: string };

function hasTextFields<Key extends string>(value: unknown, fields: readonly Key[]): value is Record<Key, string> {
	return value !== null && typeof value === "object" && fields.every(key => typeof (value as Record<Key, unknown>)[key] === "string");
}
// Lowercasing can create a new combining sequence; keep the comparison in NFC.
function courseSearchKey(value: string) {
	return value.normalize("NFC").toLowerCase().normalize("NFC");
}

function Library({ selected }: { selected: string }) {
	const uiText = useUiText();
	const locale = useUiLanguage() === "en" ? "en" : "zh-CN";
	const layers = useInteractionLayers();
	const w = useWorkspace()!;
	const router = useRouter();
	const [query, search] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const backRef = useRef<HTMLButtonElement>(null);
	const openerRef = useRef<HTMLButtonElement>(null);
	const [picked, setPicked] = useState<CoursePick[]>(selected === "*" ? [] : [{ id: selected, kind: "current" }]);
	const [filter, setFilter] = useState(selected === "*" ? "all" : "pending");
	const [target, setTarget] = useState(w.space?.id ?? "");
	const [list, setList] = useState<CurrentCourse[]>([]);
	const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
	const [archive, setArchive] = useState<LegacyCourse[]>([]);
	const [legacyView, setLegacyView] = useState<LegacyView>();
	const preview = legacyView?.course;
	const returnTo = preview ? undefined : legacyView?.opener;
	const previewIntent = useRef(0);
	const [previewPending, setPreviewPending] = useState(false);
	const replacePreviewIntent = (pending = false) => {
		setPreviewPending(pending);
		return ++previewIntent.current;
	};
	const [busy, setBusy] = useState(false);
	const assigning = useRef(false);
	const actionStatusId = useId();
	const [err, setActionError] = useState<{ action: "preview" | "assign"; detail: string }>();
	const setError = (detail: string) => setActionError(detail ? { action: "preview", detail } : undefined);
	const [refresh, bump] = useState(0);
	const check = w.fileCheck?.status;
	const verified = w.fileCheck?.revision ?? 0;
	useEffect(() => () => { previewIntent.current++; }, []);
	useLayoutEffect(() => {
		if (!legacyView) return;
		const modal = layers.getActiveModal()?.rootRef.current;
		const target = legacyView.course ? backRef.current : openerRef.current ?? searchRef.current;
		if (!target || !modal?.contains(target) || !layers.isElementEligible(target)) return;
		// Swap views without stealing focus from a control that survived, e.g. Close.
		const active = document.activeElement;
		if (active?.isConnected && active !== modal && active !== document.body && active !== document.documentElement) return;
		target.focus();
	}, [legacyView, layers]);
	const reloadCourses = () => {
		setLoadState("loading");
		bump(n => n + 1);
	};
	useEffect(() => {
		let live = true;
		const local = fetch("/api/chats", { cache: "no-store", signal: AbortSignal.timeout(30000) }).then(async response => {
			if (!response.ok) throw new Error("Could not load lessons.");
			const data = await response.json() as { chats?: unknown } | null;
			if (!Array.isArray(data?.chats) || !data.chats.every(row => hasTextFields(row, ["id", "title", "updatedAt"]))) {
				throw new Error("Invalid lesson list.");
			}
			return data.chats;
		});
		void Promise.all([local, workspaceRequest<LegacyCourse[]>({ action: "legacy" })]).then(([chats, old]) => {
			if (!live) return;
			if (!Array.isArray(old) || !old.every(row => hasTextFields(row, ["key", "source", "title", "updated"]))) {
				throw new Error("Invalid legacy lesson list.");
			}
			const remaining = old.filter(c => !c.importedId);
			setList(chats);
			setArchive(remaining);
			setLoadState("ready");
		}).catch(() => { if (live) setLoadState("error"); });
		return () => { live = false; };
	}, [refresh, verified]);
	const spaces = w.state?.spaces;
	const workspaceById = useMemo(() => {
		const index = new Map<string, NonNullable<typeof spaces>[number]>();
		// Match the old first result if a workspace ID appears more than once.
		for (const space of spaces ?? []) if (!index.has(space.id)) index.set(space.id, space);
		return index;
	}, [spaces]);
	const rows: Row[] = [...list.map(c => {
		const workspaceId = w.state?.courses[c.id]?.spaceId;
		const space = workspaceId === undefined ? undefined : workspaceById.get(workspaceId);
		return { id: c.id, title: c.title, space: space?.id, path: space?.root, updated: c.updatedAt };
	}), ...archive.map(a => ({ id: a.key, title: a.title, origin: a, updated: a.updated }))];
	const needle = courseSearchKey(query.trim());
	const filtered = rows.filter(r => (filter === "all" || (filter === "pending" ? !r.space : r.space === filter))
		&& (!needle || courseSearchKey([r.title, r.path, r.origin?.source].join(" ")).includes(needle)));
	const loadStatus = !filtered.length && loadState !== "error"
		? loadState === "loading" ? uiText("正在读取课程…") : needle && filter !== "pending" ? "" : uiText("没有匹配的课程")
		: "";
	const close = () => {
		if (busy) return;
		replacePreviewIntent();
		w.manage(undefined);
	};
	const back = () => {
		replacePreviewIntent();
		if (legacyView?.course) setLegacyView({ opener: legacyView.opener });
	};
	const open = async (row: Row, control: PreviewControl, messageId?: string) => {
		// Assignment owns this view until its result; don't lose its status or navigate behind it.
		if (assigning.current) return;
		// Only a preview read may be superseded. A switch still owns its
		// original write and navigation, but invalidates earlier previews.
		const intent = replacePreviewIntent(Boolean(row.origin));
		setError("");
		if (row.origin) {
			try {
				const course = await workspaceRequest<LegacyPreview>({ action: "legacy-view", key: row.id });
				if (intent === previewIntent.current) setLegacyView({ course, opener: { id: row.id, control } });
			} catch (e) {
				if (intent === previewIntent.current) setError(errorText(e));
			} finally {
				if (intent === previewIntent.current) setPreviewPending(false);
			}
			return;
		}
		if (row.space !== w.space?.id && !await w.act({ action: "switch", space: row.space ?? null })) return;
		close();
		router.push(retestSource({ course: row.id, messageId: messageId ?? "" }));
	};
	// A refreshed archive can remove an already-imported row. The old
	// selection keeps its kind and can never fall through to a bind.
	const currentIds = new Set(rows.filter(r => !r.origin && !r.space).map(r => r.id));
	const legacyKeys = new Set(archive.map(c => c.key));
	const ids = picked.filter(p => p.kind === "current" && currentIds.has(p.id)).map(p => p.id);
	const keys = picked.filter(p => p.kind === "legacy" && legacyKeys.has(p.id)).map(p => p.id);
	const assignCount = ids.length + keys.length;
	// A write can succeed even if its response never arrives. A failed
	// refresh leaves the old list on screen, but cannot authorize a replay.
	const reconciling = loadState !== "ready" && assignCount > 0;
	const assign = async () => {
		if (!target || assigning.current || reconciling || !assignCount) return;
		// An earlier preview must not replace the assignment status or retry control.
		replacePreviewIntent();
		// The pending control stays focusable; guard even before React commits.
		assigning.current = true;
		setBusy(true);
		setActionError(undefined);
		try {
			if (ids.length) await workspaceRequest({ action: "bind", ids, space: target });
			if (keys.length) await workspaceRequest({ action: "import", keys, space: target });
			await w.reload();
			w.manage(undefined);
			w.notice(uiText("课程已归入工作区，旧版原件保留在原处"));
		} catch (e) {
			setActionError({ action: "assign", detail: errorText(e) });
			reloadCourses();
		} finally {
			assigning.current = false;
			setBusy(false);
		}
	};
	const openAvailability = { "aria-disabled": busy || undefined, "aria-describedby": busy ? actionStatusId : undefined };
	const unavailable = err?.action === "assign" && loadState === "ready" && !assignCount;
	const actionStatus = busy ? uiText("正在归入所选课程…")
		: err?.action === "assign" && loadState === "error" ? uiText("暂时无法确认归入结果。请先重试读取课程。")
		: unavailable ? uiText("所选课程已不在可归入列表。")
		: err ? [uiText(err.action === "assign" ? "无法完成所选课程的归入，请重试。" : "无法预览这节旧课，请重试。"), uiText(err.detail)].filter(Boolean).join(" ")
		: "";
	return <HostDialog open aria-label={uiText("全局课程")} onClose={() => { close(); return busy ? "blocked" : "closed"; }}
		backdropProps={{ className: "ds-shade" }} frame={<div className="ds ds-library settings-dialog-pop" data-testid="dsh-library-dialog"
			onKeyDown={event => {
				// The host reserves native Tab. Traverse only this foreground
				// dialog and leave picker portals and modified keys alone.
				if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
				const frame = event.currentTarget;
				const top = layers.getTopLayer();
				if (top?.kind !== "modal" || !top.rootRef.current?.contains(frame) || !(event.target instanceof HTMLElement) || !frame.contains(event.target)) return;
				const fields = Array.from(frame.querySelectorAll<HTMLElement>("button, input, [tabindex]"))
					.filter(node => !node.hasAttribute("disabled") && node.getAttribute("tabindex") !== "-1" && layers.isElementEligible(node));
				if (!fields.length) return;
				event.preventDefault();
				event.stopPropagation();
				const index = fields.indexOf(event.target);
				const next = index < 0 ? (event.shiftKey ? -1 : 0) : index + (event.shiftKey ? -1 : 1);
				fields[(next + fields.length) % fields.length]?.focus();
			}} />}>
		<header className="ds-head"><h2>{preview ? preview.title : uiText("全局课程")}</h2>
			{!preview && w.verifyFiles && <Hint side="bottom" label={uiText("重新读取所有工作区的课堂记录和笔记")}>
				<button type="button" className="ds-button" data-testid="dsh-verify-files" disabled={busy} aria-disabled={check === "checking" || undefined}
					onClick={() => { if (!busy && check !== "checking") void w.verifyFiles?.(); }}>{uiText(check === "checking" ? "正在核对…" : "核对文件")}</button>
			</Hint>}
			{preview && <button ref={backRef} className="ds-button" onClick={back}><ArrowLeft size={15} />{uiText("返回")}</button>}
			<Hint label={uiText("关闭")} binding="escape" side="top">
				<button className="ds-icon" aria-label={uiText("关闭全局课程")} disabled={busy} onClick={close}><X size={18} /></button>
			</Hint>
		</header>
		{preview ? <div className="ds-scroll lh-panel-enter"><p>{preview.source} {uiText("· 只读预览")}</p><pre>{preview.excerpt || uiText("这节课没有可预览的对话文字。")}</pre></div> : <>
			<div className="ds-row ds-pad">
				<label className="ds-search"><Search size={16} /><input ref={searchRef} aria-label={uiText("搜索全部课程")} value={query} onChange={e => search(e.target.value)}
					placeholder={filter === "pending" ? uiText("搜索课名或本地路径") : locale === "en" ? "Courses, paths, questions or answers" : "搜索课名、路径、题目或回答"} /></label>
				<DshPicker value={filter} onChange={setFilter} label={uiText("筛选课程")} options={[
					{ value: "all", label: uiText("全部课程") }, { value: "pending", label: uiText("待归入工作区") },
					...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
				]} />
			</div>
			{check && w.verifyFiles && <p className="ds-pad" role={check === "failed" || check === "partial" ? "alert" : "status"}>
				{uiText(check === "failed" ? "暂时无法核对文件，请稍后重试。" : check === "partial" ? "部分课程资料暂时无法同步。请检查笔记和学习进度是否齐全。"
					: check === "ready" ? "已核对课堂记录和笔记。" : "正在核对所有工作区的课程文件…")}
			</p>}
			<div className="ds-scroll lh-panel-enter">
				{loadState === "error" && <div className="ds-error">
					<p role="alert">{uiText("无法读取课程。")}</p>
					<button type="button" className="ds-button" onClick={e => {
						if (document.activeElement === e.currentTarget) searchRef.current?.focus();
						reloadCourses();
					}}>{uiText("重试")}</button>
				</div>}
				<p role="status" className={loadStatus ? undefined : "sr-only"}>{loadStatus}</p>
				{filter !== "pending" && <ClassroomSearch query={query} scope={[filter, spaces?.map(s => [s.id, s.root])]}
					english={locale === "en"} disabled={busy}
					spaceName={(id: string) => filter === "all" ? workspaceById.get(id)?.name : undefined}
					load={(params: Record<string, unknown>, signal: AbortSignal) =>
						workspaceRequest({ ...params, ...(filter === "all" ? {} : { space: filter }) }, signal)}
					open={({ course, messageId }: { course: string; messageId?: string }) => {
						const row = rows.find(r => !r.origin && r.id === course);
						if (row) void open(row, "title", messageId);
						else setError(locale === "en" ? "Refresh the course list and try again." : "请刷新课程列表再试。");
					}} />}
				{filtered.map(r => {
					const kind = r.origin ? "legacy" : "current";
					const samePick = (pick: CoursePick) => pick.id === r.id && pick.kind === kind;
					const isLegacyOpener = kind === "legacy" && returnTo?.id === r.id;
					return <div className="ds-course" key={kind + ":" + r.id}>
						{r.space ? <FolderOpen size={17} /> : <input type="checkbox" disabled={busy} aria-label={uiText("选择") + " " + r.title} checked={picked.some(samePick)} onChange={e => {
							const checked = e.target.checked;
							setPicked(picks => {
								if (!checked) return picks.filter(pick => !samePick(pick));
								return picks.some(samePick) ? picks : [...picks, { id: r.id, kind }];
							});
						}} />}
						<button {...openAvailability} ref={isLegacyOpener && returnTo?.control === "title" ? openerRef : undefined}
							onClick={() => void open(r, "title")}><strong>{r.title}</strong><small>{r.path || uiText("待归入工作区") + (r.origin ? " · " + r.origin.source + " " + uiText("· 只读预览") : "")}</small></button>
						<time>{new Date(r.updated).toLocaleDateString(locale)}</time>
						<Hint label={uiText("打开")} side="left">
							<button {...openAvailability} ref={isLegacyOpener && returnTo?.control === "icon" ? openerRef : undefined}
								className="ds-icon" aria-label={uiText("打开") + " " + r.title} onClick={() => void open(r, "icon")}><ArrowUpRight size={16} /></button>
						</Hint>
					</div>;
				})}
			</div>
			<footer>
				{archive.length > 0 && <p>{uiText("导入所选旧课的可见对话，续课时使用最近 32,000 字的上下文。原始课程保留在原处。")}</p>}
				<p id={actionStatusId} role="status" aria-atomic="true" className={!actionStatus ? "sr-only" : busy ? undefined : "ds-error"}>{actionStatus || (previewPending ? uiText("正在读取旧课预览…") : "")}</p>
				<div className="ds-row">
					<DshPicker label={uiText("目标工作区")} busy={busy} value={target} onChange={setTarget}
						description={workspaceById.get(target)?.root} options={[
						{ value: "", label: uiText("选择目标工作区") },
						...(w.state?.spaces ?? []).map(s => ({
							value: s.id, label: picked.length ? s.root : s.name,
							hint: !picked.length && s.name !== s.root ? s.root : undefined,
						})),
					]} />
					<Hint label={uiText("选择新工作区")} side="top">
						<button className="ds-icon" aria-label={uiText("选择新工作区")} disabled={busy} onClick={() => void w.pick().then(id => { if (id) setTarget(id); })}><CirclePlus size={18} /></button>
					</Hint>
					<button type="button" className="ds-button primary" data-testid="dsh-bind" aria-disabled={busy || reconciling || (!!picked.length && !assignCount) || undefined}
						disabled={!busy && (!target || !picked.length)} onClick={() => void assign()}>{uiText("归入所选课程")}{assignCount ? " (" + assignCount + ")" : ""}</button>
				</div>
			</footer>
		</>}
	</HostDialog>;
}
