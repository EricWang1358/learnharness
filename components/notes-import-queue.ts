import { IMAGE_RECOGNITION_MAX_PAGES, IMPORT_EXTENSIONS, MAX_IMPORT_BYTES, validNotesPath } from "@/lib/notes-import-limits";
import { FACTORY_SETTINGS, isImportConcurrency, type ImportConcurrency } from "@/src/core";
import type { NotesImportResult } from "./notes-import";

type FileName = { name: string; webkitRelativePath?: string };
export const notesPath = (file: FileName): string => file.webkitRelativePath || file.name;
/** Folder imports silently exclude dot-prefixed files and directories below
 * the chosen root. The root is segment 0 and stays importable even when hidden. */
export const hiddenInFolder = (file: FileName): boolean => !!file.webkitRelativePath?.split("/").slice(1).some((part) => part.startsWith("."));
/** From the last dot of the file name, lower-cased. A dot that starts the name (".DS_Store") or ends it ("notes.") is not an extension. */
const extensionLabel = (name: string): string => {
	const dot = name.lastIndexOf(".");
	return dot > 0 && dot < name.length - 1 ? name.slice(dot).toLowerCase() : "no extension";
};
/** One line per reason for a whole pick, so a big folder cannot flood the error list. */
const unsupportedSummary = (extensions: readonly string[]): string =>
	`Skipped ${extensions.length} ${extensions.length === 1 ? "file that isn't" : "files that aren't"} text, Markdown, or PDF (${[...new Set(extensions)].join(", ")}).`;
const unsafeSummary = (count: number): string =>
	`Skipped ${count} ${count === 1 ? "file with a name" : "files with names"} the import can't use (e.g. a ':' in the name).`;
export type ImageRecognition = { provider: string; id: string; pages: number };
export interface ImportReport {
	filePath?: string;
	text: string;
	notice?: boolean;
	result?: NotesImportResult;
	recognition?: ImageRecognition;
	retryable?: boolean;
}
/** View data never retains a File, its bytes or authorization to retry it. */
export type ImportItem = Readonly<{ id: number; filePath: string; recognizing: boolean }>;
export interface ImportWork {
	readonly active: readonly ImportItem[];
	readonly waiting: readonly ImportItem[];
	readonly finished: number;
	readonly cancelled: number;
	readonly limit: ImportConcurrency;
}
export interface ImportQueueSnapshot {
	importing: boolean;
	work?: ImportWork;
	errors: string[];
	notices: string[];
	reports?: readonly ImportReport[];
	completion: number;
}
export const EMPTY_IMPORT_QUEUE: ImportQueueSnapshot = { importing: false, errors: [], notices: [], completion: 0 };

/** PR198's refill-on-completion, one-request-per-file transport, extended to
 * accept later selections. One instance per page, NOT three workers per click.
 * An image-only PDF can also wait for explicit approval. Never automatically
 * resubmit a failure or persist the File in application storage. */
export function createNotesImportQueue(post: (files: readonly File[], recognition?: ImageRecognition) => Promise<NotesImportResult[]>) {
	const listeners = new Set<() => void>();
	const pending: { file: File; index: number; row: ImportItem; recognition?: ImageRecognition }[] = [];
	const active = new Set<ImportItem>();
	const reports = new Map<number, ImportReport>();
	const awaiting = new Map<ImportReport, { file: File; index: number }>();
	let sequence = 0, jobId = 0, finished = 0, cancelled = 0;
	let limit = FACTORY_SETTINGS.graph.importConcurrency;
	let snapshot = EMPTY_IMPORT_QUEUE;
	function begin(requested?: ImportConcurrency) {
		// One limit per uninterrupted batch, even across navigation or a second pick.
		if (snapshot.importing) return;
		finished = cancelled = 0;
		limit = isImportConcurrency(requested) ? requested : FACTORY_SETTINGS.graph.importConcurrency;
	}
	function enqueue(file: File, index: number, recognition?: ImageRecognition) {
		// A confirmed OCR job has its own id, even when it reuses a report slot.
		const row = { id: ++jobId, filePath: notesPath(file), recognizing: !!recognition };
		pending.push({ file, index, row, recognition });
	}
	const publish = (completed = false) => {
		const ordered = [...reports].sort(([a], [b]) => a - b).map(([, report]) => report);
		const errors: string[] = [], notices: string[] = [];
		for (const { filePath, text, notice } of ordered) {
			if (notice && !text) continue; // DSH shows counts even for plain-text successes.
			(notice ? notices : errors).push(filePath ? `${filePath}: ${text}` : text);
		}
		const importing = active.size > 0 || pending.length > 0;
		snapshot = { importing, errors, notices, ...(ordered.length && { reports: ordered }),
			...(importing && { work: { active: [...active], waiting: pending.map(item => item.row), finished, cancelled, limit } }),
			completion: snapshot.completion + Number(completed) };
		for (const listener of [...listeners]) listener();
	};
	// Normalize a synchronously throwing transport to the same async settlement.
	const send = async (file: File, recognition?: ImageRecognition) => post([file], recognition);
	function pump(): void {
		while (active.size < limit && pending.length > 0) {
			const { file, index, recognition, row } = pending.shift()!;
			active.add(row);
			void (async () => {
				try {
					const [r] = await send(file, recognition);
					if (!r) throw new Error("Invalid import response. Check the graph before retrying.");
					if (!r.ok) {
						const details = [r.provider, r.missing?.join(", "), r.slots?.join(", ")].filter(Boolean);
						const report: ImportReport = { filePath: r.filePath, result: r,
							text: `${r.error}${r.code ? `\n${[r.code, ...details].join(" — ")}` : ""}` };
						const pages = r.skippedImagePages;
						if (!recognition && r.outcome === "failed" && r.code === "pdf_image_only" && r.imageModel?.supportsImages &&
							pages && pages > 0 && pages <= IMAGE_RECOGNITION_MAX_PAGES) {
							report.recognition = { provider: r.imageModel.provider, id: r.imageModel.id, pages };
							awaiting.set(report, { file, index });
						} else if (r.retryable === true && r.outcome === "failed" && !r.stats?.nodes && !r.stats?.chains &&
							!r.recognizedImagePages && r.code !== "pdf_image_only") {
							report.retryable = true;
							awaiting.set(report, { file, index });
						}
						reports.set(index, report);
					} else if (r.notice || r.recognizedImagePages || process.env.LH_RELEASE_PREFIX === "dsh-") {
						reports.set(index, { filePath: r.filePath, text: r.notice ?? (r.recognizedImagePages ? "Scanned pages recognized." : ""), notice: true, result: r });
					}
				} catch (error) {
					// Never retry an ambiguous response: the merge may have committed.
					reports.set(index, { filePath: notesPath(file), text: error instanceof Error ? error.message : String(error) });
				} finally {
					active.delete(row);
					finished++;
					pump();
					publish(active.size === 0 && pending.length === 0);
				}
			})();
		}
	}
	// Both actions consume the exact report once, even when paths are identical.
	// A retry is a fresh text import. It never reuses image consent.
	function resume(report: ImportReport, concurrency?: ImportConcurrency, recognition?: ImageRecognition) {
		const item = awaiting.get(report);
		if (!item) return false;
		awaiting.delete(report);
		reports.delete(item.index);
		begin(concurrency);
		enqueue(item.file, item.index, recognition);
		pump();
		publish();
		return true;
	}
	return {
		getSnapshot: () => snapshot,
		subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		dismiss() {
			reports.clear();
			awaiting.clear();
			publish();
		},
		cancelWaiting(id: number) {
			// Never abort a dispatched request. It may already have committed.
			const i = pending.findIndex(item => item.row.id === id);
			if (i < 0) return false;
			pending.splice(i, 1);
			cancelled++;
			publish();
			return true;
		},
		retry(report: ImportReport, concurrency?: ImportConcurrency) {
			return report.retryable === true && resume(report, concurrency);
		},
		recognize(report: ImportReport, concurrency?: ImportConcurrency) {
			return !!report.recognition && resume(report, concurrency, report.recognition);
		},
		append(files: readonly File[], concurrency?: ImportConcurrency) {
			if (files.length === 0) return;
			begin(concurrency);
			if (!snapshot.importing) { reports.clear(); awaiting.clear(); sequence = 0; }
			// Unsafe names and unsupported types are summed up per pick; each summary sits where its first file was.
			const unsafe: number[] = [], unsupported: { index: number; extension: string }[] = [];
			for (const file of files) {
				const index = sequence++;
				const path = notesPath(file);
				if (hiddenInFolder(file)) continue;
				if (!validNotesPath(path, file.name)) unsafe.push(index);
				else if (!IMPORT_EXTENSIONS.test(file.name)) unsupported.push({ index, extension: extensionLabel(file.name) });
				else if (file.size > MAX_IMPORT_BYTES) reports.set(index, { filePath: path, text: "Too big. Max 25 MB." });
				else enqueue(file, index);
			}
			if (unsafe.length > 0) reports.set(unsafe[0]!, { text: unsafeSummary(unsafe.length) });
			if (unsupported.length > 0) reports.set(unsupported[0]!.index, { text: unsupportedSummary(unsupported.map(({ extension }) => extension)) });
			const hadWork = active.size > 0 || pending.length > 0;
			pump();
			publish(!hadWork);
		},
	};
}
