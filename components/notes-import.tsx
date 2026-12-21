"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent, type ReactNode } from "react";
import { WaypointsIcon } from "lucide-react";
import { Hint } from "@/components/ui/hint";
import { IMAGE_RECOGNITION_MAX_PAGES, IMPORT_ACCEPT } from "@/lib/notes-import-limits.ts";
import { useInteractionLayer, useInteractionLayers } from "@/components/interaction-layers";
import { INTERACTION_LAYER_Z_BASE } from "@/components/host-dialog";
import { createNotesImportQueue, EMPTY_IMPORT_QUEUE, notesPath, type ImageRecognition, type ImportReport } from "./notes-import-queue";
import { useUiText } from "./ui-language";
import { useLargePdfAdvice } from "./large-pdf-advice";
import { OpenImportTopics } from "./dsh/import-topics";
import { useSettingsSaved } from "./settings-signal";
import { FACTORY_SETTINGS, isImportConcurrency, type ImportConcurrency } from "@/src/core";

export { MAX_IMPORT_BYTES } from "@/lib/notes-import-limits.ts";
export { notesPath } from "./notes-import-queue";

// Transport-only types: never import the server's extraction/agent module here.
export interface NotesImportResult {
	requestIndex: number;
	filePath: string;
	ok: boolean;
	outcome: "completed" | "failed" | "partial" | "aborted" | "busy";
	stats?: { nodes: number; chains?: number; droppedChains?: number };
	error?: string;
	code?: string;
	missing?: string[];
	provider?: string;
	localPort?: number;
	stage?: "extractor" | "auditor";
	retryable?: boolean;
	slots?: string[];
	notice?: string;
	skippedImagePages?: number;
	recognizedImagePages?: number;
	imageModel?: { provider: string; id: string; supportsImages: boolean };
}

/** Contributor's strict attribution: validate the complete response before
 * applying any row, even when several files have identical basenames. */
export function parseNotesImportResults(body: unknown, files: readonly File[]): NotesImportResult[] {
	const invalid = () => new Error("Invalid import response. Check the graph before retrying.");
	if (!body || typeof body !== "object" || !("results" in body) || !Array.isArray(body.results) || body.results.length !== files.length) throw invalid();
	const seen = new Set<number>();
	for (const raw of body.results) {
		if (!raw || typeof raw !== "object") throw invalid();
		const r = raw as NotesImportResult;
		if (!Number.isInteger(r.requestIndex) || r.requestIndex < 0 || r.requestIndex >= files.length || seen.has(r.requestIndex) || r.filePath !== notesPath(files[r.requestIndex]!)) throw invalid();
		seen.add(r.requestIndex);
		if (!["completed", "failed", "partial", "aborted", "busy"].includes(r.outcome) || typeof r.ok !== "boolean" || r.ok !== (r.outcome === "completed")) throw invalid();
		if (r.stats !== undefined && (!r.stats || typeof r.stats !== "object" || !Number.isFinite(r.stats.nodes) || r.stats.nodes < 0 || (r.stats.chains !== undefined && (!Number.isFinite(r.stats.chains) || r.stats.chains < 0)))) throw invalid();
		if (r.ok && !r.stats) throw invalid();
		if (!r.ok && typeof r.error !== "string") throw invalid();
		if (r.stage !== undefined && r.stage !== "extractor" && r.stage !== "auditor") throw invalid();
		if (r.localPort !== undefined && (r.code !== "extraction_local_refused" ||
			!Number.isInteger(r.localPort) || r.localPort < 1 || r.localPort > 65535)) throw invalid();
		if (r.retryable !== undefined && (typeof r.retryable !== "boolean" ||
			(r.retryable && (r.outcome !== "failed" || r.stats?.nodes || r.stats?.chains || r.recognizedImagePages)))) throw invalid();
		if (r.skippedImagePages !== undefined && (!Number.isSafeInteger(r.skippedImagePages) || r.skippedImagePages < 0)) throw invalid();
		if (r.recognizedImagePages !== undefined && (!Number.isSafeInteger(r.recognizedImagePages) ||
			r.recognizedImagePages < 0 || r.recognizedImagePages > IMAGE_RECOGNITION_MAX_PAGES ||
			(r.ok && !r.recognizedImagePages))) throw invalid();
		if (r.imageModel !== undefined) {
			const model = r.imageModel;
			if (!model || !r.skippedImagePages || typeof model.provider !== "string" || !model.provider.trim() ||
				typeof model.id !== "string" || !model.id.trim() || typeof model.supportsImages !== "boolean") throw invalid();
		}
		for (const field of ["error", "code", "provider", "notice"] as const) if (r[field] !== undefined && typeof r[field] !== "string") throw invalid();
		for (const field of ["missing", "slots"] as const) if (r[field] !== undefined && (!Array.isArray(r[field]) || !r[field]!.every((v) => typeof v === "string"))) throw invalid();
	}
	return body.results as NotesImportResult[];
}

export async function postNotesImport(files: readonly File[], recognition?: ImageRecognition): Promise<NotesImportResult[]> {
	const form = new FormData();
	if (recognition) {
		if (files.length !== 1) throw new Error("Confirm one PDF at a time.");
		form.append("imageRecognition", JSON.stringify(recognition));
	}
	for (const file of files) {
		form.append("files", file);
		form.append("paths", notesPath(file));
	}
	const response = await fetch("/api/graph/import", { method: "POST", body: form });
	let body: unknown;
	try { body = await response.json(); }
	catch { throw new Error("Invalid import response. Check the graph before retrying."); }
	if (!response.ok) {
		const detail = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? `: ${body.error}` : "";
		throw new Error(`Import request failed (HTTP ${response.status})${detail}${/[.!?]$/.test(detail) ? "" : "."} Check the graph before retrying.`);
	}
	return parseNotesImportResults(body, files);
}

// Client module singleton: shared by both home views and successive selections.
// SSR never appends Files, and uses the immutable empty server snapshot.
const pageImportQueue = createNotesImportQueue(postNotesImport);
const ImportLimit = createContext(FACTORY_SETTINGS.graph.importConcurrency);

/** The home route already resolved the first value. Re-read only after a
 * graph settings save, and leave any in-flight batch on its original limit. */
export function NotesImportPolicy({ initial = FACTORY_SETTINGS.graph.importConcurrency, children }: {
	initial?: ImportConcurrency; children: ReactNode;
}) {
	const [limit, setLimit] = useState(initial);
	const pending = useRef<AbortController | null>(null);
	useEffect(() => {
		setLimit(initial);
		return () => pending.current?.abort();
	}, [initial]);
	useSettingsSaved(section => {
		if (section !== "graph") return;
		pending.current?.abort();
		pending.current = new AbortController();
		const { signal } = pending.current;
		void fetch("/api/settings", { signal, cache: "no-store" }).then(async response => {
			if (!response.ok) return;
			const body = await response.json();
			if (signal.aborted || !body || typeof body !== "object" || !("settings" in body)) return;
			const saved = body.settings?.graph?.importConcurrency;
			setLimit(isImportConcurrency(saved) ? saved : FACTORY_SETTINGS.graph.importConcurrency);
		}).catch(() => { /* Keep the last known limit. */ });
	});
	return <ImportLimit.Provider value={limit}>{children}</ImportLimit.Provider>;
}

export function useNotesImport(callbacks: { onStart?: () => void; onFinish?: () => void } = {}) {
	const advise = useLargePdfAdvice();
	const concurrency = useContext(ImportLimit);
	const snapshot = useSyncExternalStore(pageImportQueue.subscribe, pageImportQueue.getSnapshot, () => EMPTY_IMPORT_QUEUE);
	const latest = useRef(callbacks);
	latest.current = callbacks;
	const seenCompletion = useRef(snapshot.completion);
	useEffect(() => {
		if (seenCompletion.current !== snapshot.completion) {
			seenCompletion.current = snapshot.completion;
			latest.current.onFinish?.();
		}
	}, [snapshot.completion]);
	// Keep reports reusable across progress updates while calling the latest
	// page callback and reading the setting for the next uninterrupted batch.
	const retry = useCallback((report: ImportReport) => {
		if (pageImportQueue.retry(report, concurrency)) latest.current.onStart?.();
	}, [concurrency]);
	const recognize = useCallback((report: ImportReport) => {
		if (pageImportQueue.recognize(report, concurrency)) latest.current.onStart?.();
	}, [concurrency]);
	return {
		errors: snapshot.errors, notices: snapshot.notices, importing: snapshot.importing,
		...(process.env.LH_RELEASE_PREFIX === "dsh-" && { feedback: {
			reports: snapshot.reports ?? [],
			work: snapshot.work,
			cancelWaiting: pageImportQueue.cancelWaiting,
			dismiss: pageImportQueue.dismiss,
			retry, recognize,
		} }),
		onImportFiles: (files: FileList | null) => {
			if (!files || files.length === 0) return;
			// The picker is reset immediately, before the optional advice closes.
			const picked = Array.from(files);
			advise(picked, "graph", () => {
				latest.current.onStart?.();
				pageImportQueue.append(picked, concurrency);
			});
		},
	};
}

/** PR198's shared Files / Folder native picker. Unlike the donor, it remains
 * available while work is running; later selections join the SAME queue. */
export function NotesImportControl({ importing, onImportFiles }: { importing: boolean; onImportFiles: (files: FileList | null) => void }) {
	const filesRef = useRef<HTMLInputElement>(null);
	const folderRef = useRef<HTMLInputElement>(null);
	const [open, setOpen] = useState(false);
	const hintId = useId();
	const onChange = (event: ChangeEvent<HTMLInputElement>) => {
		onImportFiles(event.target.files);
		event.target.value = "";
	};
	const rootRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const focusedOnce = useRef(false);
	const restoreTrigger = useRef(false);
	const interactions = useInteractionLayers();
	const close = (restore = false) => {
		restoreTrigger.current = restore && panelRef.current?.contains(document.activeElement) === true;
		setOpen(false);
	};
	const popupLayer = useInteractionLayer({ kind: "popup", enabled: open, rootRef: panelRef, anchorRef: rootRef,
		onClose: reason => { close(reason === "escape"); return "closed"; } });
	useEffect(() => {
		if (!open) {
			focusedOnce.current = false;
			if (restoreTrigger.current) {
				restoreTrigger.current = false;
				if (interactions.isElementEligible(triggerRef.current)) triggerRef.current?.focus({ preventScroll: true });
			}
			return;
		}
		if (focusedOnce.current || !popupLayer.isTop) return;
		const item = panelRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
		if (item) {
			focusedOnce.current = true;
			item.focus({ preventScroll: true });
		}
	}, [open, popupLayer.isTop, interactions]);
	const t = useUiText();
	const openTopics = useContext(OpenImportTopics);
	const label = t("Extract files into the graph");
	const choices = [[t("Files"), filesRef], [t("Folder"), folderRef]] as const;
	return (
		<div ref={rootRef} className="relative shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg backdrop-blur"
			onBlur={(event) => { if (interactions.isElementEligible(panelRef.current) && !event.currentTarget.contains(event.relatedTarget)) close(); }}>
			<input ref={filesRef} type="file" multiple accept={IMPORT_ACCEPT} className="hidden" onChange={onChange} />
			<input ref={folderRef} type="file" {...{ webkitdirectory: "" }} className="hidden" onChange={onChange} />
			<Hint label={label} side="bottom">
				<button ref={triggerRef} type="button" onClick={() => { if (open) close(); else setOpen(true); }} aria-expanded={open} aria-haspopup="menu" data-testid="import-notes"
					className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent">
					<WaypointsIcon className="size-3" />{importing ? t("Extracting…") : t("Extract files…")}
				</button>
			</Hint>
			{open && (
				<div ref={panelRef} role="menu" aria-label={label} aria-describedby={hintId} style={{ zIndex: INTERACTION_LAYER_Z_BASE + popupLayer.order }} className="absolute right-0 top-full mt-1 w-52 rounded-lg border bg-card p-1 shadow-lg"
					onKeyDown={event => {
						const { key, currentTarget } = event;
						if (!popupLayer.isTop || !["Home", "End", "ArrowDown", "ArrowUp"].includes(key)) return;
						const items = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
						if (!items.length) return;
						const index = items.indexOf(document.activeElement as HTMLButtonElement);
						const step = key === "ArrowUp" ? -1 : 1;
						const start = index < 0 ? (step > 0 ? -1 : 0) : index;
						const next = key === "Home" ? 0 : key === "End" ? items.length - 1 : (start + step + items.length) % items.length;
						event.preventDefault();
						event.stopPropagation();
						items[next]?.focus({ preventScroll: true });
					}}>
					<div role="none"><p id={hintId} className="px-2 py-1.5 text-xs leading-relaxed text-muted-foreground">{openTopics
						? t("Extract topics into the global graph, or study a previous import.") : t("For lessons, attach material to a session instead.")}</p></div>
					{choices.map(([label, input]) => <button key={label} type="button" role="menuitem" className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent"
						onClick={() => { close(true); input.current?.click(); }}>{label}</button>)}
					{openTopics && <button type="button" role="menuitem" data-testid="browse-imports"
						className="mt-1 block w-full border-t px-2 py-2 text-left text-xs hover:bg-accent"
						onClick={() => { close(); openTopics(null); }}>{t("Learn from imported files")}</button>}
				</div>
			)}
		</div>
	);
}

export function NotesImportErrors({ errors }: { errors: readonly string[] }) {
	return <>{errors.map((error, i) => <p key={i} role="alert" className="max-w-full whitespace-pre-wrap break-words text-xs text-error">{error}</p>)}</>;
}
export function NotesImportNotices({ notices }: { notices: readonly string[] }) {
	return <>{notices.map((notice, i) => <p key={i} role="status" className="max-w-full whitespace-pre-wrap break-words text-xs text-muted-foreground">{notice}</p>)}</>;
}
