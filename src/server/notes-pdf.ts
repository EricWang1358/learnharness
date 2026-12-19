import { processImage } from "../agent/image-processing/index.ts";
import { renderOpenPdfPage } from "../agent/subagents/headless.ts";
import { openPdfBytes } from "../agent/subagents/pdf-ops.ts";
import { extraction } from "./chat-handler.ts";
import { dshNotesSubagentFor } from "./dsh-runtime.ts";
import { classroomDesktop } from "./dsh-workspaces.ts";
import { sourceDirectory } from "./source-organization.ts";

/** Resolve the actual desktop extraction role without running inference. */
export async function notesImportImageModel() {
	if (!classroomDesktop()) return;
	try {
		const { model, input } = await dshNotesSubagentFor("extractor");
		if (input) return { provider: model.provider, id: model.id, supportsImages: input.includes("image") };
	} catch {
		// Catalog failures must not mask the original per-file result.
		return;
	}
}

/** Only the confirmed image-only upload reaches this point. Use fresh bytes
 * from the same immutable File because pdfjs may detach the conversion buffer.
 * Never reopen a user path or render ahead of the current extraction job. */
export async function importScannedPdf(
	file: File, filePath: string, pages: number[], model: { provider: string; id: string }, signal: AbortSignal,
) {
	let opened: Awaited<ReturnType<typeof openPdfBytes>> | undefined;
	try {
		return await extraction.importNotes({
			filePath, text: "",
			images: {
				provider: model.provider, id: model.id, pages, signal,
				async render(number, active) {
					active.throwIfAborted();
					opened ??= await openPdfBytes(new Uint8Array(await file.arrayBuffer()), active);
					const page = await opened.doc.getPage(number);
					try {
						const png = await renderOpenPdfPage(page, { dpi: 150, fitLongSide: 2000 }, active);
						const image = await processImage(png, "image/png");
						active.throwIfAborted();
						if (!image.ok) throw new Error("Could not prepare the scanned page.");
						return { type: "image", mimeType: image.mimeType, data: image.data };
					} finally { page.cleanup(); }
				},
			},
		}, () => sourceDirectory.registerImport(filePath));
	} finally {
		await opened?.task.destroy().catch(() => {});
	}
}
