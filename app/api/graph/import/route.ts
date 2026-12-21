/**
 * POST /api/graph/import — the format-agnostic front door's transport
 * (vision §1, 2026-09-13): raw personal-notes files in, one extraction run
 * per file through the SAME pipeline the sessions use. Multipart form data
 * (field "files"); the pipeline mints a deterministic source id per file
 * path, persists the source record (the file's provenance + the run's usage),
 * and runs
 * extractor → auditor → merger over the raw text.
 *
 * Only filename extensions listed in lib/notes-import-limits.ts are taken.
 * Among those files, a PDF (spotted by its %PDF- header) is converted to
 * Markdown first. For other files, a zero byte in the first 8 KiB is a
 * binary-file heuristic; strict UTF-8 decoding also rejects malformed
 * text. Only an explicit single-file confirmation can send image-only pages
 * to the selected DSH extractor. Default imports never send page images.
 *
 * Small concurrency cap: the model calls are the slow part, and a burst of
 * 25 simultaneous runs would trip provider rate limits — a 3-wide worker
 * pool keeps the run registry (the dock's status chips) and the ledgers
 * healthy. The dock's chips + graph refetch track progress live through
 * /api/graph/status, as with session runs.
 */
import {
	convertPdf, extraction, extractionNetworkError, type ExtractionNetworkError, ExtractionStageUnavailableError, importScannedPdf, joinPages,
	NotesImageModelError, NotesImportError, notesImportImageModel, sourceDirectory,
} from "@/src/server";
import {
	IMAGE_RECOGNITION_MAX_PAGES, IMPORT_EXTENSIONS, MAX_IMPORT_BODY_BYTES, MAX_IMPORT_BYTES,
	UNSUPPORTED_TYPE_MESSAGE, validNotesPath,
} from "@/lib/notes-import-limits.ts";
import { FormBodyLimitError, readBoundedFormData } from "@/lib/bounded-form-data.ts";
import {
	emit,
	ModelsNotConfiguredError,
	PROVIDER_KEY_MISSING_CODE,
	ProviderKeyMissingError,
	type EmissionStats,
} from "@/src/core";

export const dynamic = "force-dynamic";

interface ImportResult {
	requestIndex: number;
	outcome: "completed" | "failed" | "partial" | "aborted" | "busy";
	filePath: string;
	ok: boolean;
	stats?: EmissionStats;
	error?: string;
	/** Stable refusal reasons so the client can separate model setup from PDF conversion. */
	code?: "models_not_configured" | (typeof PROVIDER_KEY_MISSING_CODE) | "extraction_model_unavailable"
		| "pdf_image_only" | "pdf_no_text" | "pdf_image_model_changed" | "pdf_image_unsupported"
		| "pdf_image_mismatch" | "pdf_image_limit" | "pdf_image_failed" | ExtractionNetworkError["code"];
	missing?: string[];
	/** Only the selected provider ID and a verified loopback port, never a URL. */
	provider?: string;
	localPort?: number;
	stage?: ExtractionNetworkError["stage"];
	/** The server knows no graph merge was attempted. Never infer this from a zero count. */
	retryable?: boolean;
	slots?: string[];
	/** Shown beside a completed import (every PDF: scanner text may be wrong). */
	notice?: string;
	/** Blank pages are not counted. No images are transmitted in a text import. */
	skippedImagePages?: number;
	recognizedImagePages?: number;
	imageModel?: { provider: string; id: string; supportsImages: boolean };
}

const MAX_PDF_PAGES = 1000;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const IMAGE_PAGE_LIMIT_MESSAGE = `Image recognition supports up to ${IMAGE_RECOGNITION_MAX_PAGES} scanned pages per file.`;

function imageOnlyMessage(pages: number, model: ImportResult["imageModel"]) {
	const notice = "This PDF contains only scanned images. Images are not sent automatically.";
	if (!model) return notice;
	if (pages > IMAGE_RECOGNITION_MAX_PAGES) return `${notice} ${IMAGE_PAGE_LIMIT_MESSAGE}`;
	return model.supportsImages
		? `${notice} Confirm image recognition to import this file.`
		: `${notice} The selected extraction model does not support image input.`;
}

type NotesFile =
	| { kind: "notes"; text: string; notice?: string; skippedImagePages?: number }
	| { kind: "scan"; pages: number[] }
	| { kind: "refused"; error: string; code?: "pdf_no_text" };

/** The model identity is a confirmation, never a client-chosen route. */
function parseConfirmation(value: FormDataEntryValue) {
	if (typeof value !== "string" || value.length > 2048) return;
	try {
		const parsed = JSON.parse(value);
		if (!parsed || typeof parsed !== "object" || Object.keys(parsed).length !== 3) return;
		const { provider, id, pages } = parsed;
		if (typeof provider !== "string" || !provider.trim() || typeof id !== "string" || !id.trim() ||
			typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 1) return;
		return { provider, id, pages };
	} catch { return; }
}

/** A PDF becomes page-marked Markdown; any other accepted file is read as text. */
async function readNotesFile(file: File, signal?: AbortSignal): Promise<NotesFile> {
	if (!IMPORT_EXTENSIONS.test(file.name)) return { kind: "refused", error: UNSUPPORTED_TYPE_MESSAGE };
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (!PDF_MAGIC.every((byte, i) => bytes[i] === byte)) {
		if (bytes.subarray(0, 8192).includes(0)) return { kind: "refused", error: "This file isn't plain text." };
		try {
			return { kind: "notes", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
		} catch {
			return { kind: "refused", error: "This file isn't valid UTF-8. Save a UTF-8 copy and try again." };
		}
	}
	const pdf = await convertPdf(bytes, MAX_PDF_PAGES, { signal });
	switch (pdf.kind) {
		case "unreadable":
			return { kind: "refused", error: "Could not open this PDF." };
		case "too-long":
			return { kind: "refused", error: "Too long. Max 1,000 pages." };
		case "converted": {
			const text = joinPages(pdf.pages);
			const images = pdf.pages.filter((page) => page.kind === "image-only");
			const skipped = images.length;
			if (!text) return skipped > 0
				? { kind: "scan", pages: images.map(page => page.number) }
				: { kind: "refused", code: "pdf_no_text", error: "This PDF is blank or contains no extractable text." };
			const omission = skipped > 0 ? ` Imported text only. Skipped ${skipped} image-only ${skipped === 1 ? "page" : "pages"}.` : "";
			return { kind: "notes", text, notice: `Scanned pages may have errors.${omission}`, skippedImagePages: skipped };
		}
	}
}

export async function POST(request: Request) {
	let form: FormData;
	try {
		form = await readBoundedFormData(request, MAX_IMPORT_BODY_BYTES);
	} catch (err) {
		const oversized = err instanceof FormBodyLimitError;
		return Response.json({ results: [] as ImportResult[], error: oversized
			? "Import request is too large. Select fewer files."
			: "Could not read the upload. It may be incomplete; please select the files again." }, { status: oversized ? 413 : 400 });
	}
	const files = form.getAll("files").filter((f): f is File => f instanceof File);
	if (files.reduce((total, file) => total + file.size, 0) > MAX_IMPORT_BYTES) {
		return Response.json({ results: [] as ImportResult[], error: "Too big. Max 25 MB." }, { status: 413 });
	}
	if (files.length === 0) {
		return Response.json({ results: [] as ImportResult[], error: "no files" }, { status: 400 });
	}
	const fields = form.getAll("imageRecognition");
	const confirmation = fields.length === 1 ? parseConfirmation(fields[0]!) : undefined;
	if (fields.length && (!confirmation || files.length !== 1 || form.getAll("files").length !== 1)) {
		return Response.json({ results: [], error: "Image recognition requires one file and a valid confirmation." }, { status: 400 });
	}

	// PR198: folder-relative identity, matched to either browser filename form.
	// Validate every path before conversions, metadata writes, or model calls.
	const suppliedPaths = form.getAll("paths");
	if (suppliedPaths.length > 0 && (suppliedPaths.length !== files.length || suppliedPaths.some((p) => typeof p !== "string"))) {
		return Response.json({ results: [], error: "Invalid import paths" }, { status: 400 });
	}
	const paths = suppliedPaths.length > 0 ? suppliedPaths as string[] : files.map((f) => f.name);
	if (files.some((file, i) => !validNotesPath(paths[i]!, file.name))) {
		return Response.json({ results: [], error: "Import contains an unsafe or mismatched relative path" }, { status: 400 });
	}
	const results: ImportResult[] = [];
	const queue = files.map((file, requestIndex) => ({ file, requestIndex, filePath: paths[requestIndex]! }));
	const workers = Array.from({ length: Math.min(3, files.length) }, async () => {
		for (;;) {
			const next = queue.shift();
			if (!next) return;
			const { file, requestIndex, filePath } = next;
			const result: Pick<ImportResult, "filePath" | "requestIndex" | "skippedImagePages"> = { filePath, requestIndex };
			try {
				const notes = await readNotesFile(file, confirmation ? request.signal : undefined);
				if (confirmation) {
					if (notes.kind !== "scan" || notes.pages.length !== confirmation.pages) {
						results.push({ ...result, outcome: "failed", ok: false, code: "pdf_image_mismatch",
							error: "This file does not match the confirmed image-only PDF. Select it again." });
					} else if (notes.pages.length > IMAGE_RECOGNITION_MAX_PAGES) {
						results.push({ ...result, outcome: "failed", ok: false, code: "pdf_image_limit",
							error: IMAGE_PAGE_LIMIT_MESSAGE });
					} else {
						const stats = await importScannedPdf(file, filePath, notes.pages, confirmation, request.signal);
						results.push({ ...result, outcome: "completed", ok: true, stats, recognizedImagePages: notes.pages.length,
							notice: "Scanned pages may have errors." });
					}
					continue;
				}
				if (notes.kind === "scan") {
					results.push({ ...result, outcome: "failed", ok: false, code: "pdf_image_only", skippedImagePages: notes.pages.length });
					continue;
				}
				if (notes.kind === "refused") {
					results.push({ ...result, outcome: "failed", ok: false, error: notes.error, code: notes.code });
					continue;
				}
				result.skippedImagePages = notes.skippedImagePages;
				const stats = await extraction.importNotes({ filePath, text: notes.text }, () => sourceDirectory.registerImport(filePath));
				results.push({ ...result, outcome: "completed", ok: true, stats, notice: notes.notice });
			} catch (err) {
				if (err instanceof ModelsNotConfiguredError) {
					results.push({ ...result, ok: false, outcome: "failed", error: err.envelope.error,
						code: "models_not_configured", missing: err.envelope.missing, retryable: true });
				} else if (err instanceof ProviderKeyMissingError) {
					results.push({ ...result, ok: false, outcome: "failed", error: err.envelope.error,
						code: PROVIDER_KEY_MISSING_CODE, provider: err.envelope.provider, slots: err.envelope.slots, retryable: true });
				} else {
					const progress = err instanceof NotesImportError ? err : undefined;
					const cause = progress ? progress.cause : err;
					const outcome = progress ? progress.outcome === "failed" && progress.mergeStarted ? "partial" : progress.outcome
						: confirmation && request.signal.aborted ? "aborted" : "failed";
					const network = progress && (outcome === "failed" || outcome === "partial") ? extractionNetworkError(cause) : undefined;
					let code: ImportResult["code"];
					if (network) code = network.code;
					else if (cause instanceof NotesImageModelError) code = cause.code;
					else if (cause instanceof ExtractionStageUnavailableError) {
						code = confirmation && cause.role === "extractor" ? "pdf_image_unsupported" : "extraction_model_unavailable";
					} else if (confirmation && (outcome === "failed" || outcome === "partial")) code = "pdf_image_failed";
					let error = err instanceof Error ? err.message : String(err);
					if (confirmation && !(err instanceof NotesImportError)) {
						error = outcome === "aborted" ? "Notes import cancelled." : "Could not read the scanned PDF.";
					}
					results.push({ ...result, ok: false, outcome, code, error: network?.message ?? error, stats: progress?.partialStats,
						...(network && { stage: network.stage, provider: network.provider, localPort: network.localPort }),
						...(outcome === "failed" && progress && !progress.mergeStarted && !progress.partialStats.nodes &&
							!progress.partialStats.chains && !progress.recognizedImagePages && { retryable: true }),
						recognizedImagePages: confirmation ? progress?.recognizedImagePages ?? 0 : undefined });
				}
			} finally { emit("sources-changed", {}); }
		}
	});
	await Promise.all(workers);
	// One live capability lookup per batch, only if images were omitted.
	const withImages = results.filter(result => result.skippedImagePages);
	if (withImages.length) {
		const imageModel = await notesImportImageModel();
		for (const result of withImages) {
			result.imageModel = imageModel;
			if (result.code === "pdf_image_only" && result.skippedImagePages) {
				result.error = imageOnlyMessage(result.skippedImagePages, imageModel);
			}
		}
	}
	return Response.json({ results });
}
