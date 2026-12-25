"use client";

import { createContext, memo, useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Dumbbell, FileText, GraduationCap, Search, X } from "lucide-react";
import Link from "next/link";
import { MAX_GRAPH_CONTEXT_PICKS, type GraphContextPick, type GraphSnapshot } from "@/src/core";
import { ToolContentResponse } from "../ai-elements/message";
import { HostDialog } from "../host-dialog";
import { useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";

/** null opens the file browser, a path goes straight to its topics. */
export const OpenImportTopics = createContext<((filePath: string | null) => void) | null>(null);
type StartedFrom = NonNullable<GraphSnapshot["startedFrom"]>[string];
type TopicFiles = Map<string, (GraphContextPick & { sessions?: StartedFrom })[]>;

/** Imports live in the global graph, even when the canvas is scoped to a
 * workspace. Use all provenance, including matches to pre-existing nodes. */
async function readTopics(signal: AbortSignal): Promise<TopicFiles> {
	const response = await fetch("/api/graph?practice=1", { cache: "no-store", signal });
	if (!response.ok) throw new Error("Graph not available");
	const { propositions, fileSources, startedFrom }: Pick<GraphSnapshot, "propositions" | "fileSources" | "startedFrom"> = await response.json();
	const sources = new Map(Object.entries(fileSources));
	const files: TopicFiles = new Map();
	for (const { id, name, statement, provenance } of propositions) {
		const paths = new Set(provenance.map(point => sources.get(point.chatId)));
		for (const path of paths) {
			if (!path) continue;
			const rows = files.get(path) ?? [];
			rows.push({ id, name, statement, sessions: startedFrom?.[id] });
			files.set(path, rows);
		}
	}
	return files;
}

export function TopicSessions({ sessions }: { sessions?: StartedFrom }) {
	const t = useUiText();
	if (!sessions?.length) return null;
	return <details className="mt-2 text-xs" data-testid="topic-sessions">
		<summary className="cursor-pointer text-muted-foreground hover:text-foreground">{t("Started here")} · {sessions.length}</summary>
		<ul className="mt-1 max-h-36 list-none overflow-y-auto overscroll-contain p-0">
			{sessions.map(s => <li key={s.id}>
				<Link href={"/chat/" + encodeURIComponent(s.id)} prefetch={false}
					className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent">
					<span className="shrink-0 text-muted-foreground">{s.practice ? t("Practice") : t("Teach")}</span>
					<span className="min-w-0 flex-1 truncate" title={s.title}>{s.title || t("Untitled")}</span>
					<ChevronRight aria-hidden size={14} />
				</Link>
			</li>)}
		</ul>
	</details>;
}

const TopicText = memo(function TopicText({ text }: { text: string }) {
	return <ToolContentResponse mode="static" className="mt-1.5 [--lh-prose-size:14px] [--lh-prose-leading:1.6]">{text}</ToolContentResponse>;
});

export function ImportTopics({ filePath, onClose, initialSelection, onStudy, busy }: {
	filePath: string | null;
	onClose(): void;
	initialSelection?: ReadonlySet<string>;
	onStudy(mode: "teach" | "practice", picks: GraphContextPick[], source: string): void;
	busy?: boolean;
}) {
	const t = useUiText();
	const title = useId();
	const input = useRef<HTMLInputElement>(null);
	const [files, setFiles] = useState<TopicFiles | "failed">();
	const [source, setSource] = useState(filePath);
	const [fileQuery, setFileQuery] = useState("");
	const [selected, setSelected] = useState<ReadonlySet<string>>(() => initialSelection ?? new Set());
	const [reload, setReload] = useState(0);
	const [query, setQuery] = useState("");
	useEffect(() => {
		const request = new AbortController();
		readTopics(request.signal).then(rows => {
			if (!request.signal.aborted) setFiles(rows);
		}, () => { if (!request.signal.aborted) setFiles("failed"); });
		return () => request.abort();
	}, [reload]);
	function browse(path: string | null) {
		setSource(path);
		setQuery("");
		setSelected(initialSelection ?? new Set());
		input.current?.focus();
	}
	const listing = source === null;
	const paths = listing && files instanceof Map ? [...files.keys()]
		.filter(path => path.toLowerCase().includes(fileQuery.trim().toLowerCase()))
		.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) : [];
	const needle = query.trim().toLowerCase();
	const rows = !listing && files instanceof Map ? files.get(source) ?? [] : [];
	const visible = needle ? rows.filter(row => (row.name + " " + row.statement).toLowerCase().includes(needle)) : rows;
	const picked = rows.filter(row => selected.has(row.id));
	function study(mode: "teach" | "practice") {
		// Only the selected propositions belong in a new session, never
		// the linked session ids, titles or previous answers.
		if (source) onStudy(mode, picked.map(({ id, name, statement }) => ({ id, name, statement })), source);
	}
	const all = visible.length > 0 && visible.every(row => selected.has(row.id));
	const tooMany = picked.length + visible.filter(row => !selected.has(row.id)).length > MAX_GRAPH_CONTEXT_PICKS;
	const ready = !busy && picked.length > 0 && picked.length <= MAX_GRAPH_CONTEXT_PICKS;
	function toggle(items: GraphContextPick[], check: boolean) {
		setSelected(previous => {
			const next = new Set(previous);
			for (const item of items) {
				if (check) next.add(item.id);
				else next.delete(item.id);
			}
			return rows.filter(row => next.has(row.id)).length > MAX_GRAPH_CONTEXT_PICKS && check ? previous : next;
		});
	}
	return <HostDialog open onClose={onClose} initialFocusRef={input} aria-labelledby={title}
		backdropProps={{ className: "ds-access-backdrop" }}
		frame={<div data-testid="import-topics" className="settings-dialog-pop ds flex h-[min(80dvh,44rem)] max-h-[calc(100dvh-56px)] w-full max-w-[44rem] flex-col overflow-hidden rounded-[18px] border border-(--ds-line) bg-(--ds-surface) shadow-(--ds-shadow)" />}>
		<header className="shrink-0 border-b border-(--ds-line) px-5 pt-4 pb-3">
			<div className="flex items-center gap-2">
				{!filePath && !listing ? <Hint label={t("Back")} side="bottom">
					<button type="button" className="ds-icon" onClick={() => browse(null)}
						aria-label={t("Back")}><ArrowLeft size={17} aria-hidden /></button>
				</Hint> : <FileText size={18} aria-hidden />}
				<h2 id={title} className="min-w-0 flex-1">{listing ? t("Learn from imported files") : t("Topics from this file")}</h2>
				<Hint label={t("Close")} binding="escape" side="left">
					<button type="button" className="ds-icon" aria-label={t("Close")} onClick={onClose}><X size={17} aria-hidden /></button>
				</Hint>
			</div>
			{source && <p title={source} className="mt-1 truncate">{t("全局图谱")} · {source}</p>}
			<p className="mt-1">{t("Use extracted topics in this workspace. Attach the original file for exact wording or questions.")}</p>
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<label className="flex min-w-0 flex-1 basis-48 items-center gap-2 rounded-lg border border-(--ds-line) bg-(--ds-side) px-3 py-2 focus-within:border-(--ds-muted)">
					<Search size={15} aria-hidden className="text-(--ds-muted)" />
					<input type="search" ref={input} value={listing ? fileQuery : query} onChange={e => (listing ? setFileQuery : setQuery)(e.target.value)}
						placeholder={listing ? t("Search file names") : t("搜索知识点…")}
						aria-label={listing ? t("Search file names") : t("搜索知识点")} className="min-w-0 flex-1 bg-transparent" />
				</label>
				{files instanceof Map && !listing && <small role="status" className="tabular-nums">{t("Topics shown: {visible} of {total}")
					.replace("{visible}", String(visible.length)).replace("{total}", String(rows.length))}</small>}
			</div>
			{rows.length > 0 && <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
				<button type="button" className="font-medium hover:underline" disabled={!visible.length || (!all && tooMany)}
					onClick={() => toggle(visible, !all)}>{all ? t("Deselect visible topics") : needle ? t("全选搜索结果") : t("Select all")}</button>
				{picked.length > 0 && <button type="button" className="text-muted-foreground hover:underline" onClick={() => setSelected(new Set())}>{t("清空选择")}</button>}
				{(tooMany || picked.length >= MAX_GRAPH_CONTEXT_PICKS) && <small>{t("Up to {n} topics per session. Narrow your search or choose a few.").replace("{n}", String(MAX_GRAPH_CONTEXT_PICKS))}</small>}
			</div>}
		</header>
		<div key={source} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5" tabIndex={0}>
			{files === undefined ? <p className="py-8 text-center" role="status">{t("Loading topics…")}</p>
				: files === "failed" ? <div className="py-8 text-center">
					<p role="alert">{t("Could not load topics. Try again without importing the file again.")}</p>
					<button className="ds-button mt-3" type="button" onClick={() => { setFiles(undefined); setReload(n => n + 1); }}>{t("Retry")}</button>
				</div>
				: listing ? !paths.length ? <p className="py-8 text-center">{files.size ? t("No matching files.") : t("No imported files with topics yet.")}</p>
					: <ul className="m-0 list-none divide-y divide-(--ds-line) p-0">
						{paths.map(path => <li key={path}>
							<button type="button" data-testid="imported-file" className="flex w-full items-center gap-3 rounded-lg px-2 py-4 text-left hover:bg-accent"
								onClick={() => browse(path)}>
								<FileText size={16} aria-hidden className="shrink-0 text-muted-foreground" />
								<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{path}</span>
								<small>{t("{n} topics").replace("{n}", String(files.get(path)!.length))}</small>
								<ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
							</button>
						</li>)}
					</ul>
				: !visible.length ? <p className="py-8 text-center">{rows.length ? t("没有匹配的知识点") : t("No topics are currently linked to this file.")}</p>
				: <ol className="m-0 list-none divide-y divide-(--ds-line) p-0">
					{visible.map(row => <li key={row.id} className="py-3.5 [overflow-wrap:anywhere]">
						<label className="flex cursor-pointer items-start gap-2.5">
							<input type="checkbox" checked={selected.has(row.id)} disabled={!selected.has(row.id) && picked.length >= MAX_GRAPH_CONTEXT_PICKS}
								onChange={e => toggle([row], e.target.checked)} className="mt-1 size-4 shrink-0 accent-(--ds-active)" />
							<strong className="text-[15px]">{row.name}</strong>
						</label>
						<div className="pl-[1.625rem]"><TopicText text={row.statement} /><TopicSessions sessions={row.sessions} /></div>
					</li>)}
				</ol>}
		</div>
		{source && rows.length > 0 && <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--ds-line) px-5 py-3">
			<div className="mr-auto min-w-0">
				<strong aria-live="polite">{t("{n} topics selected").replace("{n}", String(picked.length))}</strong>
				<p>{t("Review your draft before sending.")}</p>
			</div>
			<button type="button" data-testid="study-import" className="ds-button" disabled={!ready} onClick={() => study("teach")}>
				<GraduationCap size={16} aria-hidden />{t("Teach me")}
			</button>
			<button type="button" data-testid="practice-import" className="ds-button primary" disabled={!ready} onClick={() => study("practice")}>
				<Dumbbell size={16} aria-hidden />{t("Quiz me")}
			</button>
		</footer>}
	</HostDialog>;
}
