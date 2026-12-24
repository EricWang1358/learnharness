import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { loadLearnerImage, type LearnerImage } from "./learner-image.ts";
import { loadPdfFigureSource } from "./pdf-figure.ts";
import type { ShowImageDetails } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";

/**
 * show_image (issue #363): put one of the learner's image files — or a
 * rendered PDF page / fractional crop — into the lesson as-is.
 * Teaching and practice, always on when the snapshot port is available.
 *
 * The picture lands in the record (`details` → the tool part's output →
 * ImageCard). For regular image files, the agent's result is text-only
 * (owner decision: read is how the agent looks at an image file). For PDF
 * pages/crops, the rendered image is also returned to the agent so it can
 * confirm the crop. Every result includes the snapshotId for problem
 * attachments.
 */

const pdfCropSchema = Type.Object({
	x: Type.Number({ minimum: 0, maximum: 1, description: "Left edge as a fraction of page width (0..1)" }),
	y: Type.Number({ minimum: 0, maximum: 1, description: "Top edge as a fraction of page height (0..1)" }),
	width: Type.Number({ exclusiveMinimum: 0, maximum: 1, description: "Crop width as a fraction of page width (0..1)" }),
	height: Type.Number({ exclusiveMinimum: 0, maximum: 1, description: "Crop height as a fraction of page height (0..1)" }),
}, { description: "Optional fractional crop region from top-left corner (requires page)." });

const showImageInput = Type.Object({
	path: Type.String({ minLength: 1, description: "Path to the learner's image or PDF file (relative or absolute)" }),
	page: Type.Optional(Type.Integer({ minimum: 1, description: "1-based PDF page number. When provided, path is treated as a PDF." })),
	crop: Type.Optional(pdfCropSchema),
	caption: Type.Optional(Type.String({ description: "One short line shown under the image" })),
});

function validateCrop(crop: { x: number; y: number; width: number; height: number }): void {
	const { x, y, width, height } = crop;
	if (![x, y, width, height].every(Number.isFinite)) {
		throw new Error("crop x, y, width, and height must be finite numbers");
	}
	if (width <= 0 || height <= 0) {
		throw new Error("crop width and height must be greater than 0");
	}
	const slack = 1e-9;
	if (x < 0 || y < 0 || x + width > 1 + slack || y + height > 1 + slack) {
		throw new Error("crop must lie inside the page (0 <= x, y; x + width <= 1; y + height <= 1)");
	}
}

function snapshotNote(snapshotId: string): string {
	return `Snapshot ID: ${snapshotId}. Pass this snapshotId in the problem tool's attachments when this figure belongs to a problem.`;
}

function toDetails(image: LearnerImage, caption?: string): ShowImageDetails {
	const trimmed = caption?.trim();
	return {
		path: image.path,
		...(trimmed ? { caption: trimmed } : {}),
		mimeType: image.mimeType,
		snapshotId: image.snapshotId,
		width: image.width,
		height: image.height,
	};
}

export function createShowImageTool(ctx: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot">; canAnnotate?: boolean }): AgentTool<typeof showImageInput> {
	const canAnnotate = ctx.canAnnotate ?? true;
	return {
		name: "show_image",
		label: "show_image",
		description:
			"Show one of the learner's image files (jpg, png, gif, webp, bmp) or a PDF page/crop (pass page, and optionally fractional crop) in the lesson as-is, with an optional caption. " +
			"Instant. For regular images, the result only confirms what was shown — the image is not sent back to you; use read to look at it. " +
			"For PDF pages/crops, the rendered image is sent back so you can verify it. " +
			"Every result includes a snapshotId you can pass in the problem tool's attachments when the figure belongs to a problem. " +
			(canAnnotate
				? "To draw marks on the image, call visual with its path instead. Visual results display automatically: do not repeat a newly delivered result. "
				: "") +
			"Show a picture again only when resurfacing it meaningfully helps the current explanation. Local paths follow File access settings; use ls to discover allowed folders.",
		parameters: showImageInput,
		execute: serverExecute("show_image", showImageInput, async ({ path, page, crop, caption }, { signal }): Promise<ImageFileResult> => {
			if (crop !== undefined && page === undefined) {
				throw new Error("crop requires page (1-based PDF page number)");
			}
			if (page !== undefined) {
				if (!Number.isInteger(page) || page < 1) {
					throw new Error("page must be an integer >= 1");
				}
				if (crop !== undefined) validateCrop(crop);
				const source = await loadPdfFigureSource(path, page, signal);
				let image: LearnerImage;
				try {
					if (crop !== undefined) {
						image = await source.crop(
							{
								x: crop.x * source.pageImage.width,
								y: crop.y * source.pageImage.height,
								width: crop.width * source.pageImage.width,
								height: crop.height * source.pageImage.height,
							},
							signal,
						);
					} else {
						image = source.pageImage;
					}
				} finally {
					await source.close().catch(() => {});
				}
				signal?.throwIfAborted();
				ctx.chatStore.saveImageSnapshot(ctx.chatId, image.snapshotId, image);
				const label = crop !== undefined ? `PDF page ${page} crop` : `PDF page ${page}`;
				return {
					text: `Shown to the learner: ${image.path} (${label}, ${image.width}×${image.height}). ${snapshotNote(image.snapshotId)}`,
					images: [{ data: image.data, mimeType: image.mimeType }],
					details: toDetails(image, caption),
				};
			}
			const image = await loadLearnerImage(path, signal);
			signal?.throwIfAborted();
			ctx.chatStore.saveImageSnapshot(ctx.chatId, image.snapshotId, image);
			return {
				text: `Shown to the learner: ${image.path} (${image.width}×${image.height}). ${snapshotNote(image.snapshotId)}`,
				details: toDetails(image, caption),
			};
		}),
	};
}
