"use client";
import { useUiLanguage, useUiText } from "../ui-language";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUp, AtSign, Check, Eye, File, FileText, Folder, FolderOpen, Pencil, RefreshCw, Save } from "lucide-react";
import { Streamdown } from "streamdown";
import { mergeNote, movedPath, type FileEntry, type WorkspaceFile } from "@/src/core";
import { useServerEvent } from "@/components/server-events";
import { useLargePdfAdvice } from "../large-pdf-advice";
import { drafts, reconciliationDrafts, type Edit } from "./file-drafts";
import { HtmlPreview } from "./html-preview";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";
import { Hint } from "@/components/ui/hint";

const parent = (path: string) => path.split("/").slice(0, -1).join("/");
const md = (path: string) => /\.(?:md|markdown)$/iu.test(path);
const preview = (path: string) => /\.(?:png|jpe?g|gif|webp|pdf)$/iu.test(path);
const normalizeHeadingText = (text: string) =>
	text.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
const gfmHeadingSlug = (text: string) =>
	text.normalize("NFC").trim().toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, "")
		.replace(/\s/gu, "-");
const compactHeadingSlug = (text: string) =>
	gfmHeadingSlug(text).replace(/-+/gu, "-").replace(/^-+|-+$/gu, "");
const looseHeadingSlug = (text: string) =>
	text.normalize("NFC").trim().toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}_]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
const headingSlugs = [gfmHeadingSlug, compactHeadingSlug, looseHeadingSlug];

function findHeadingElement(container: HTMLElement, target: string): HTMLElement | undefined {
	const trimmed = target.normalize("NFC").trim();
	if (!trimmed) return undefined;
	const lower = trimmed.toLowerCase();
	const normalized = lower.replace(/\s+/gu, " ");
	const headings = Array.from(container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"));
	if (!headings.length) return undefined;
	for (const el of headings) {
		if (el.id && el.id.normalize("NFC").trim().toLowerCase() === lower) return el;
	}
	for (const el of headings) {
		if (normalizeHeadingText(el.textContent ?? "") === normalized) return el;
	}
	// Check primary slugs across all headings before duplicate (-1, -2) suffixes.
	for (const toSlug of headingSlugs) {
		const seen = new Map<string, number>();
		const used = new Set<string>();
		let duplicateMatch: HTMLElement | undefined;
		for (const el of headings) {
			const base = toSlug(el.textContent ?? "");
			if (!base) continue;
			if (base === lower) return el;
			let count = seen.get(base) ?? 0;
			let slug = count === 0 ? base : `${base}-${count}`;
			while (used.has(slug)) {
				count++;
				slug = `${base}-${count}`;
			}
			seen.set(base, count + 1);
			used.add(slug);
			if (!duplicateMatch && slug === lower) duplicateMatch = el;
		}
		if (duplicateMatch) return duplicateMatch;
	}
	return undefined;
}

function scrollContainerToElement(container: HTMLElement, target: HTMLElement) {
	const containerRect = container.getBoundingClientRect();
	const targetRect = target.getBoundingClientRect();
	const currentTop = Number.isFinite(container.scrollTop) ? container.scrollTop : 0;
	const rawTop = currentTop + (targetRect.top - containerRect.top) - 12;
	const maxTop = container.scrollHeight - container.clientHeight;
	container.scrollTop = Math.max(0, maxTop > 0 ? Math.min(rawTop, maxTop) : rawTop);
}

type Write = { ok: true; file: WorkspaceFile; merged: boolean } | { ok: false; current: WorkspaceFile; incoming: string };

export function Conflict({ current, incoming, busy, saving, initialText, onEdit, onSave, onKeep }: {
	current: WorkspaceFile; incoming: string; busy: boolean; saving?: boolean;
	initialText?: string; onEdit?: (text: string) => void; onSave: (text: string) => void; onKeep: () => void;
}) {
	const uiText = useUiText();
	const lang = useUiLanguage();
	const [text, setText] = useState(initialText ?? current.text);
	const editText = (value: string) => {
		if (saving) return;
		setText(value);
		onEdit?.(value);
	};
	const old = current.text.split(/\r?\n/u), next = incoming.split(/\r?\n/u);
	let i = 0, a = old.length, b = next.length;
	while (i < a && i < b && old[i] === next[i]) i++;
	while (a > i && b > i && old[a - 1] === next[b - 1]) { a--; b--; }
	return <div className="ds-conflict" data-testid="dsh-conflict">
		<h3>{uiText("同一段有两处修改")}</h3><p>{uiText("已保留磁盘上的版本。核对差异后，在下方编辑要保存的内容。")}</p>
		<small>{uiText("当前原件 · 从第")} {i + 1}{lang === "en" ? "" : " 行起"}</small><pre>{old.slice(i,a).join("\n") || uiText("（空）")}</pre>
		<small>{uiText("待合并内容")}</small><pre>{next.slice(i,b).join("\n") || uiText("（空）")}</pre>
		<div className="ds-row"><button className="ds-button" disabled={saving} onClick={() => editText(current.text)}>{uiText("从原件编辑")}</button>
			<button className="ds-button" disabled={saving} onClick={() => editText(incoming)}>{uiText("从新版本编辑")}</button></div>
		<textarea aria-label={uiText("合并后的完整内容")} rows={10} value={text} readOnly={saving} onChange={e => editText(e.target.value)} />
		<div className="ds-row"><button className="ds-button" onClick={onKeep} disabled={busy}>{uiText("保留原件")}</button>
			<button className="ds-button primary" onClick={() => onSave(text)} disabled={busy}>{uiText("保存合并结果")}</button>
			{saving !== undefined && <small role="status" aria-atomic="true">{saving && uiText("保存中…")}</small>}</div>
	</div>;
}

function Editor({ course, path, heading, headingToken }: {
	course: string; path: string; heading?: string; headingToken?: object;
}) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const id = course + "/" + path;
	const [doc, set] = useState<Edit | undefined>(() => drafts.get(id));
	const docRef = useRef(doc);
	const articleRef = useRef<HTMLElement>(null);
	const handledHeading = useRef<object | undefined>(undefined);
	const [conflict, review] = useState<WorkspaceFile>();
	const [error, fail] = useState<{ kind: "read" | "save"; message: string }>();
	const [busy, saving] = useState(false);
	const [edit, setEdit] = useState(!!doc);
	const sequence = useRef(0);
	const action = useRef(false);
	const readOnly = w.state?.courses[course]?.permission === "read-only";
	const dirty = !!doc && doc.text !== doc.base.text;
	const reconciliation = doc && reconciliationDrafts.get(doc);
	const latest = w.state?.tasks.find(t => t.course === course && t.file === path && !t.unchanged && t.status === "completed")?.updated;
	const replace = useCallback((value: Edit) => {
		if (value.text === value.base.text) drafts.delete(id); else drafts.set(id, value);
		docRef.current = value;
		set(value);
	}, [id]);
	const read = useCallback(async () => {
		if (action.current) return;
		const n = ++sequence.current;
		try {
			const disk = await workspaceRequest<WorkspaceFile>({ action: "read", course, path });
			if (n !== sequence.current) return;
			const d = docRef.current;
			fail(undefined);
			if (!d || d.text === d.base.text) {
				if (!disk.exists) { fail({ kind: "read", message: uiText("文件已移动或删除。") }); return; }
				replace({ base: disk, text: disk.text });
				review(undefined);
			} else if (disk.revision !== d.base.revision) {
				const merged = mergeNote(d.base.text, disk.text, d.text);
				if (!merged.ok || !disk.exists) { review(disk); return; }
				replace({ base: disk, text: merged.text });
				review(undefined);
			}
		} catch (e) { if (n === sequence.current) fail({ kind: "read", message: errorText(e) }); }
	}, [course, path, replace]);
	useEffect(() => {
		void read();
		window.addEventListener("focus", read);
		return () => { ++sequence.current; window.removeEventListener("focus", read); };
	}, [read, latest]);
	useEffect(() => {
		if (!heading || !headingToken || handledHeading.current === headingToken) return;
		// Preserve active edits and conflicts instead of forcing preview mode.
		if (conflict || edit || !md(path)) {
			handledHeading.current = headingToken;
			return;
		}
		if (!doc) return;
		const article = articleRef.current;
		if (!article) return;
		handledHeading.current = headingToken;
		const scroller = article.closest<HTMLElement>(".ds-scroll");
		const target = findHeadingElement(article, heading);
		if (scroller && target) scrollContainerToElement(scroller, target);
	}, [heading, headingToken, conflict, edit, path, doc]);
	const save = async (base: WorkspaceFile, text: string) => {
		if (action.current) return;
		++sequence.current;
		action.current = true;
		// Keep the exact submitted draft and merge base if the disk changes again.
		const submitted = { base, text };
		replace(submitted);
		const cachedAtSubmit = drafts.get(id);
		saving(true);
		try {
			const result = await workspaceRequest<Write>({ action: "save", course, base, text });
			if (!result.ok) { review(result.current); return; }
			// This file may have been reopened and edited while this request was pending.
			if (docRef.current === submitted && drafts.get(id) === cachedAtSubmit) {
				replace({ base: result.file, text: result.file.text });
				review(undefined); fail(undefined);
			}
			w.notice(result.merged ? uiText("已合并并保存修改") : uiText("已保存原件"));
		} catch (e) { fail({ kind: "save", message: errorText(e) }); }
		finally { action.current = false; saving(false); }
	};
	return <div className="ds-doc">
		<div className="ds-row">
			<span className="ds-filename" title={path}>{path.split("/").at(-1)}{dirty ? " " + uiText("· 未保存") : ""}</span>
			<Hint label={uiText("重新读取原件")} side="bottom">
				<button className="ds-icon" aria-label={uiText("重新读取原件")} onClick={() => void read()}><RefreshCw size={15} /></button>
			</Hint>
			{md(path) && !conflict && <>
				<Hint label={edit ? uiText("预览") : uiText("编辑原件")} side="bottom">
					<button className="ds-icon" data-testid="dsh-edit" aria-label={edit ? uiText("预览") : uiText("编辑原件")} onClick={() => setEdit(!edit)}>{edit ? <Eye size={16} /> : <Pencil size={15} />}</button>
				</Hint>
				{(edit || dirty) && <Hint label={uiText("保存")} binding="mod+s" side="bottom">
					<button className="ds-button" data-testid="dsh-save" disabled={!doc || readOnly || busy || !dirty} onClick={() => doc && void save(doc.base, doc.text)}><Save size={15} />{uiText("保存")}</button>
				</Hint>}
			</>}
		</div>
		{error && <p className="ds-error">{error.message}</p>}
		{doc && (conflict ? <Conflict key={conflict.revision} current={conflict} incoming={doc.text} busy={busy || readOnly} saving={busy}
			initialText={reconciliation?.revision === conflict.revision ? reconciliation.text : undefined}
			onEdit={text => reconciliationDrafts.set(doc, { revision: conflict.revision, text })}
			onSave={text => void save(conflict, text)} onKeep={() => { replace({ base: conflict, text: conflict.text }); review(undefined); }} />
			: edit ? <><textarea className="ds-editor" data-testid="dsh-note-editor" aria-label={uiText("编辑 Markdown 原件")} value={doc.text} readOnly={readOnly || busy}
				onChange={e => replace({ base: doc.base, text: e.target.value })}
				onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (!readOnly && dirty) void save(doc.base, doc.text); } }} />
				<small>{readOnly ? uiText("当前为仅查看") : dirty ? uiText("草稿保留在此窗口，按 Ctrl + S 保存到原文件") : uiText(error?.kind === "read" ? "显示上次读取的内容" : "已与磁盘同步")}</small></>
				: md(path) ? <article ref={articleRef} className="ds-markdown"><Streamdown mode="static" components={{ img: () => null, a: ({ children }) => <span>{children}</span> }}>{doc.text}</Streamdown></article>
				: /\.html?$/iu.test(path) ? !error && <HtmlPreview key={doc.base.revision} filename={path.split("/").at(-1)!} html={doc.text} />
				: <pre>{doc.text}</pre>)}
	</div>;
}

type MediaRead = { kind: "loading"; retry?: boolean } | { kind: "ready"; url: string; revision: number } | { kind: "error"; message: string };

function Media({ course, path, previewSize }: { course: string; path: string; previewSize: React.RefObject<number | null> }) {
	const uiText = useUiText();
	const [preview, set] = useState<MediaRead>({ kind: "loading" });
	const [revision, reload] = useState(0);
	const pending = useRef(true);
	const refresh = () => {
		if (pending.current || preview.kind === "loading") return;
		pending.current = true;
		set({ kind: "loading", retry: preview.kind === "error" });
		reload(n => n + 1);
	};
	useEffect(() => {
		let live = true, src = "";
		pending.current = true;
		void workspaceRequest<{ mime: string; data: string }>({ action: "preview", course, path }).then(r => {
			if (!live) return;
			const blob = new Blob([Uint8Array.from(atob(r.data), c => c.charCodeAt(0))], { type: r.mime });
			src = URL.createObjectURL(blob);
			previewSize.current = blob.size;
			set({ kind: "ready", url: src, revision });
		}).catch(e => { if (live) set({ kind: "error", message: errorText(e) }); })
			.finally(() => { if (live) pending.current = false; });
		return () => { live = false; previewSize.current = null; if (src) URL.revokeObjectURL(src); };
	}, [course, path, revision, previewSize]);
	const loading = preview.kind === "loading";
	const reloaded = preview.kind === "ready" && preview.revision === revision && revision > 0;
	const retry = preview.kind === "error" || (preview.kind === "loading" && preview.retry);
	let content = null;
	if (preview.kind === "ready") {
		if (/\.pdf$/iu.test(path)) content = <iframe title={path} src={preview.url} />;
		// eslint-disable-next-line @next/next/no-img-element -- The local preview is a browser-only object URL.
		else content = <img src={preview.url} alt={path} />;
	}
	return <>
		<div className="ds-row">
			<button type="button" className="ds-button" aria-disabled={loading || undefined} onClick={refresh}>
				<RefreshCw size={15} />{uiText(retry ? "重试" : "重新读取原件")}
			</button>
			<small role="status" aria-atomic="true">{loading ? uiText("正在读取文件…") : reloaded ? uiText("已重新读取。") : ""}</small>
		</div>
		{preview.kind === "error" && <p className="ds-error" role="alert">{uiText(preview.message)}</p>}
		{content}
	</>;
}

// Shared workspace refreshes need not rebuild the unchanged directory rows.
const DirectoryRows = memo(function DirectoryRows({ items, onFolder, onFile }: {
	items?: FileEntry[]; onFolder: (path: string) => void; onFile: (path: string) => void;
}) {
	return <>{items?.map(f => <button key={f.path} title={f.path} className="ds-file" onClick={() => f.folder ? onFolder(f.path) : onFile(f.path)}>
		{f.folder ? <Folder size={16} /> : md(f.path) ? <FileText size={16} /> : <File size={16} />}
		<span>{f.name}</span>{!f.folder && <small>{Math.ceil(f.bytes / 1024)} KB</small>}</button>)}</>;
});

export function Files({ course }: { course: string }) {
	const uiText = useUiText();
	const advise = useLargePdfAdvice();
	const previewSize = useRef<number | null>(null);
	const w = useWorkspace()!;
	const panel = w.panel?.tab === "files" ? w.panel : undefined;
	const path = panel?.path;
	const heading = panel?.heading;
	const prefs = w.state?.courses[course];
	const space = w.state?.spaces.find(s => s.id === prefs?.spaceId);
	const [at, setAt] = useState(path ? parent(path) : "");
	const [items, list] = useState<FileEntry[]>();
	const [error, fail] = useState("");
	const [revision, reload] = useState(0);
	useServerEvent("workspace-changed", ({ folderChange }) => {
		if (folderChange?.course !== course) return;
		setAt(folder => movedPath(folder, folderChange));
		reload(n => n + 1);
	});
	const results = w.state?.tasks.filter(t => t.course === course && t.file && !t.unchanged && t.status === "completed") ?? [];
	useEffect(() => {
		if (path) { setAt(parent(path)); return; }
		if (!space) return;
		let live = true;
		list(undefined); fail("");
		void workspaceRequest<FileEntry[]>({ action: "list", course, at }).then(r => { if (live) list(r); }).catch(e => { if (live) fail(errorText(e)); });
		return () => { live = false; };
	}, [at, course, path, space?.id, revision, results[0]?.updated]);
	const show = w.show;
	const open = useCallback((path?: string) => show({ tab: "files", course, path }), [show, course]);
	if (!space) return <button className="ds-button" onClick={() => w.manage(course)}>{uiText("先为本课选择工作区")}</button>;
	const reference = (path: string) => {
		// The list can cover files above the preview limit. Deep links may
		// have only a preview. Never ask the host for another read here.
		const size = previewSize.current ?? items?.find(item => item.path === path && !item.folder)?.bytes;
		if (size === undefined) return w.reference(course, path);
		advise([{ name: path.split("/").at(-1)!, size }], "attachment", () => w.reference(course, path));
	};
	const listStatus = error || (!items ? uiText("读取中…") : !items.length ? uiText("这个文件夹还是空的。") : "");
	return <>
		<div className="ds-row ds-filebar">
			{path ? <Hint label={uiText("返回目录")} side="bottom">
				<button className="ds-icon" aria-label={uiText("返回目录")} onClick={() => open()}><ArrowLeft size={16} /></button>
			</Hint>
				: <Hint label={uiText("上一级")} side="bottom">
					<button className="ds-icon" aria-label={uiText("上一级")} disabled={!at} onClick={() => setAt(parent(at))}><ArrowUp size={16} /></button>
				</Hint>}
			<Hint label={uiText("返回目录")} description={space.root} side="bottom">
				<button className="ds-filename" onClick={() => { setAt(""); open(); }}>{space.name}{at ? "/" + at : ""}</button>
			</Hint>
			{path && course === w.current && <Hint label={uiText("引用")} description={uiText("仅将相对路径插入对话草稿，手动发送后再读文件")} side="bottom">
				<button className="ds-button" data-testid="dsh-reference" onClick={() => reference(path)}><AtSign size={14} />{uiText("引用")}</button>
			</Hint>}
			{!path && <Hint label={uiText("刷新目录")} side="bottom">
				<button className="ds-icon" aria-label={uiText("刷新目录")} onClick={() => reload(n => n + 1)}><RefreshCw size={15} /></button>
			</Hint>}
			<Hint label={uiText("打开此文件夹")} side="bottom">
				<button className="ds-icon" aria-label={uiText("打开此文件夹")} onClick={() => w.openFolder(space.id, at)}><FolderOpen size={17} /></button>
			</Hint>
		</div>
		{path ? preview(path) ? <Media key={course + "/" + path} course={course} path={path} previewSize={previewSize} /> : <Editor key={space.id + "/" + course + "/" + path} course={course} path={path} heading={heading} headingToken={heading ? panel : undefined} /> : <>
			{results.length > 0 && !at && <div className="ds-recent"><h3>{uiText("本课成果")}</h3>
				{Array.from(new Set(results.map(t => t.file!))).slice(0, 8).map(file => <button className="ds-file" key={file} onClick={() => open(file)}>
					<FileText size={16} /><span>{file.split("/").at(-1)}</span><Check size={14} /></button>)}</div>}
			<p role="status" aria-atomic="true" className={error ? "ds-error" : listStatus ? undefined : "sr-only"}>{listStatus}</p>
			<DirectoryRows items={items} onFolder={setAt} onFile={open} />
		</>}
	</>;
}
