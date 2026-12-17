"use client";
import { DshPicker } from "./picker";
import { useUiText } from "../ui-language";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowUpRight, Bot, CirclePlus, FolderOpen, FolderPlus, LibraryBig, Network, Search, PanelsTopLeft, X } from "lucide-react";
import type { ChatListItem, LegacyCourse } from "@/src/core";
import { HostDialog } from "@/components/host-dialog";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";

export function WorkspaceNav() {
	const uiText = useUiText();
	const w = useWorkspace();
	const router = useRouter();
	if (!w) return null;
	const newSpace = async (id?: string) => {
		if (id === w.state?.active) return;
		const ok = id === "+" ? await w.pick() : await w.act({ action: "switch", space: id || null });
		if (ok && w.current) router.push("/chat/new");
	};
	return <div className="ds ds-nav">
		<div className="ds-row">
			<DshPicker variant="compact" className="ds-space" title={w.space?.root ?? uiText("选择工作区")}
				value={w.space?.id ?? ""} testId="dsh-space" label={uiText("切换工作区")} onChange={newSpace}
				options={[
					{ value: "", label: uiText("待归入工作区") },
					...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
					{ value: "+", label: uiText("＋ 打开本机文件夹") },
				]}>
				<FolderOpen size={17} /><span>{w.space?.name ?? (w.state?.spaces.length ? uiText("待归入工作区") : uiText("选择工作区"))}</span>
			</DshPicker>
			<button aria-label={uiText("打开本机工作区")} data-testid="dsh-add-space" className="ds-icon" title={uiText("打开本机文件夹")} onClick={() => void newSpace("+")}><FolderPlus size={17} /></button>
		</div>
		{w.space && <button className="ds-path" title={uiText("打开") + " " + w.space.root} onClick={() => w.openFolder(w.space!.id)}>{w.space.root}</button>}
		<button className="ds-navitem" data-testid="dsh-library" onClick={() => w.manage("*")}><LibraryBig size={16} /><span className="truncate">{uiText("全局课程")}</span></button>
		<button className="ds-navitem" data-testid="dsh-graph" onClick={() => router.push("/")}><Network size={16} /><span className="truncate">{uiText("学习图谱")}</span></button>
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
		<button className="ds-navitem" data-testid="dsh-native" disabled={!w.state} title={uiText("使用原生 DSH 对话和工具，随时返回课堂")} onClick={w.openNative}>
			<PanelsTopLeft size={16} />{uiText("DSH 工作区")}
		</button>
	</div>;
}

export function CourseLibrary() {
	const w = useWorkspace();
	return w?.library ? <Library key={w.library} selected={w.library} /> : null;
}

type Row = { id: string; title: string; origin?: LegacyCourse; path?: string; space?: string; updated: string };
function Library({ selected }: { selected: string }) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const router = useRouter();
	const [query, search] = useState("");
	const [picked, setPicked] = useState<string[]>(selected === "*" ? [] : [selected]);
	const [filter, setFilter] = useState(selected === "*" ? "all" : "pending");
	const [target, setTarget] = useState(w.space?.id ?? "");
	const [list, setList] = useState<ChatListItem[]>();
	const [archive, setArchive] = useState<LegacyCourse[]>([]);
	const [preview, setPreview] = useState<(LegacyCourse & { excerpt?: string })>();
	const [busy, setBusy] = useState(false);
	const [err, setError] = useState("");
	const [refresh, bump] = useState(0);
	useEffect(() => {
		let live = true;
		void Promise.all([fetch("/api/chats", { cache: "no-store" }).then(r => r.json()) as Promise<{ chats: ChatListItem[] }>,
			workspaceRequest<LegacyCourse[]>({ action: "legacy" })]).then(([local, old]) => {
			if (live) { setList(local.chats); setArchive(old.filter(c => !c.importedId)); }
		}).catch(e => { if (live) setError(errorText(e)); });
		return () => { live = false; };
	}, [refresh]);
	const rows: Row[] = [...(list ?? []).map(c => {
		const space = w.state?.spaces.find(s => s.id === w.state?.courses[c.id]?.spaceId);
		return { id: c.id, title: c.title, space: space?.id, path: space?.root, updated: c.updatedAt };
	}), ...archive.map(a => ({ id: a.key, title: a.title, origin: a, updated: a.updated }))];
	const filtered = rows.filter(r => (filter === "all" || (filter === "pending" ? !r.space : r.space === filter))
		&& [r.title, r.path, r.origin?.source].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
	const close = () => { if (!busy) w.manage(undefined); };
	const open = async (row: Row) => {
		setError("");
		if (row.origin) {
			try { setPreview(await workspaceRequest({ action: "legacy-view", key: row.id })); }
			catch (e) { setError(errorText(e)); }
			return;
		}
		if (row.space !== w.space?.id && !await w.act({ action: "switch", space: row.space ?? null })) return;
		close();
		router.push("/chat/" + row.id);
	};
	const assign = async () => {
		if (!target || busy || !picked.length) return;
		setBusy(true);
		setError("");
		const legacy = new Set(archive.map(a => a.key));
		const keys = picked.filter(id => legacy.has(id));
		const ids = picked.filter(id => !legacy.has(id));
		try {
			if (ids.length) await workspaceRequest({ action: "bind", ids, space: target });
			if (keys.length) await workspaceRequest({ action: "import", keys, space: target });
			await w.reload();
			w.manage(undefined);
			w.notice(uiText("课程已归入工作区，旧版原件保留在原处"));
		} catch (e) { setError(errorText(e)); bump(n => n + 1); }
		finally { setBusy(false); }
	};
	return <HostDialog open aria-label={uiText("全局课程")} onClose={() => { close(); return busy ? "blocked" : "closed"; }}
		backdropProps={{ className: "ds-shade" }} frame={<div className="ds ds-library" data-testid="dsh-library-dialog" />}>
		<header className="ds-head"><h2>{preview ? preview.title : uiText("全局课程")}</h2>
			{preview && <button className="ds-button" onClick={() => setPreview(undefined)}><ArrowLeft size={15} />{uiText("返回")}</button>}
			<button className="ds-icon" title={uiText("关闭")} aria-label={uiText("关闭全局课程")} disabled={busy} onClick={close}><X size={18} /></button>
		</header>
		{preview ? <div className="ds-scroll"><p>{preview.source} {uiText("· 只读预览")}</p><pre>{preview.excerpt || uiText("这节课没有可预览的对话文字。")}</pre></div> : <>
			<div className="ds-row ds-pad">
				<label className="ds-search"><Search size={16} /><input aria-label={uiText("搜索全部课程")} value={query} onChange={e => search(e.target.value)} placeholder={uiText("搜索课名或本地路径")} /></label>
				<DshPicker value={filter} onChange={setFilter} label={uiText("筛选课程")} options={[
					{ value: "all", label: uiText("全部课程") }, { value: "pending", label: uiText("待归入工作区") },
					...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
				]} />
			</div>
			<div className="ds-scroll">
				{!filtered.length && <p>{list ? uiText("没有匹配的课程") : uiText("正在读取课程…")}</p>}
				{filtered.map(r => <div className="ds-course" key={r.id}>
					{r.space ? <FolderOpen size={17} /> : <input type="checkbox" aria-label={uiText("选择") + " " + r.title} checked={picked.includes(r.id)} onChange={e => setPicked(e.target.checked ? [...picked, r.id] : picked.filter(id => id !== r.id))} />}
					<button onClick={() => void open(r)}><strong>{r.title}</strong><small>{r.path || uiText("待归入工作区") + (r.origin ? " · " + r.origin.source + " " + uiText("· 只读预览") : "")}</small></button>
					<time>{new Date(r.updated).toLocaleDateString("zh-CN")}</time>
					<button className="ds-icon" aria-label={uiText("打开") + " " + r.title} onClick={() => void open(r)}><ArrowUpRight size={16} /></button>
				</div>)}
			</div>
			<footer>
				{archive.length > 0 && <p>{uiText("导入所选旧课的可见对话，续课时使用最近 32,000 字的上下文。原始课程保留在原处。")}</p>}
				{err && <p className="ds-error">{err}</p>}
				<div className="ds-row">
					<DshPicker label={uiText("目标工作区")} value={target} onChange={setTarget} options={[
						{ value: "", label: uiText("选择目标工作区") },
						...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.root })),
					]} />
					<button className="ds-icon" title={uiText("选择新工作区")} onClick={() => void w.pick().then(id => { if (id) setTarget(id); })}><CirclePlus size={18} /></button>
					<button className="ds-button primary" data-testid="dsh-bind" disabled={busy || !target || !picked.length} onClick={() => void assign()}>{uiText("归入所选课程")}{picked.length ? " (" + picked.length + ")" : ""}</button>
				</div>
			</footer>
		</>}
	</HostDialog>;
}
