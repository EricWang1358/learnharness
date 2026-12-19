import { IMAGE_RECOGNITION_MAX_PAGES, IMPORT_EXTENSIONS, MAX_IMPORT_BYTES, validNotesPath } from "@/lib/notes-import-limits";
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
}
export interface ImportQueueSnapshot {
	importing: boolean;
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
	const pending: { file: File; index: number; recognition?: ImageRecognition }[] = [];
	const reports = new Map<number, ImportReport>();
	const awaiting = new Map<ImportReport, { file: File; index: number }>();
	let active = 0, sequence = 0;
	let snapshot = EMPTY_IMPORT_QUEUE;
	const publish = (completed = false) => {
		const ordered = [...reports].sort(([a], [b]) => a - b).map(([, report]) => report);
		const errors: string[] = [], notices: string[] = [];
		for (const { filePath, text, notice } of ordered) {
			(notice ? notices : errors).push(filePath ? `${filePath}: ${text}` : text);
		}
		snapshot = { importing: active > 0 || pending.length > 0, errors, notices, ...(ordered.length && { reports: ordered }),
			completion: snapshot.completion + Number(completed) };
		for (const listener of [...listeners]) listener();
	};
	// Normalize a synchronously throwing transport to the same async settlement.
	const send = async (file: File, recognition?: ImageRecognition) => post([file], recognition);
	function pump(): void {
		while (active < 3 && pending.length > 0) {
			const { file, index, recognition } = pending.shift()!;
			active++;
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
						}
						reports.set(index, report);
					} else if (r.notice || r.recognizedImagePages) {
						reports.set(index, { filePath: r.filePath, text: r.notice ?? "Scanned pages recognized.", notice: true, result: r });
					}
				} catch (error) {
					// Never retry an ambiguous response: the merge may have committed.
					reports.set(index, { filePath: notesPath(file), text: error instanceof Error ? error.message : String(error) });
				} finally {
					active--;
					pump();
					publish(active === 0 && pending.length === 0);
				}
			})();
		}
	}
	return {
		getSnapshot: () => snapshot,
		subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		dismiss() {
			reports.clear();
			awaiting.clear();
			publish();
		},
		recognize(report: ImportReport) {
			// The exact report is the approval target, even for duplicate paths.
			// A stale dialog or double click can never approve a different file.
			const item = awaiting.get(report);
			if (!item || !report.recognition) return false;
			awaiting.delete(report);
			reports.delete(item.index);
			pending.push({ ...item, recognition: report.recognition });
			pump();
			publish();
			return true;
		},
		append(files: readonly File[]) {
			if (files.length === 0) return;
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
				else pending.push({ file, index });
			}
			if (unsafe.length > 0) reports.set(unsafe[0]!, { text: unsafeSummary(unsafe.length) });
			if (unsupported.length > 0) reports.set(unsupported[0]!.index, { text: unsupportedSummary(unsupported.map(({ extension }) => extension)) });
			const hadWork = active > 0 || pending.length > 0;
			pump();
			publish(!hadWork);
		},
	};
}
