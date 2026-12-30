import { isSubmissionImageMimeType } from "@/src/core";
import { MAX_IMPORT_BODY_BYTES } from "@/lib/notes-import-limits";
import { LONG_IMAGE_MAX_PARTS } from "@/dsh-plugin/src/long-image.js";
import type { CaptureClipboardSubmission } from "./plugin-submission-adapters";

/** Clipboard files and items can expose the same native file through separate
 * JS wrappers. Keep one copy across the two lists and preserve repeats within
 * a list when the learner actually copied the same image more than once. */
export function claimClipboardImages(event: ClipboardEvent, receive?: (files: File[]) => void): boolean {
	const transfer = event.clipboardData;
	if (!receive || event.defaultPrevented || !transfer) return false;
	const files = Array.from(transfer.files ?? []).filter(file => file.type.startsWith("image/"));
	const key = (file: File) => JSON.stringify([file.name, file.size, file.type]);
	const remainingMatches = new Map<string, number>();
	for (const file of files) {
		const signature = key(file);
		remainingMatches.set(signature, (remainingMatches.get(signature) ?? 0) + 1);
	}
	for (const item of Array.from(transfer.items ?? [])) {
		if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
		let file = item.getAsFile();
		if (!file) continue;
		if (!file.type) file = new File([file], file.name, { type: item.type, lastModified: file.lastModified });
		const signature = key(file);
		const matches = remainingMatches.get(signature) ?? 0;
		if (matches) remainingMatches.set(signature, matches - 1);
		else files.push(file);
	}
	if (!files.length) return false;
	event.preventDefault();
	receive(files);
	return true;
}

export type ClipboardImage = { id: number; file: File; parts?: readonly File[] };
const encodedSize = (file: File) => 4 * Math.ceil(file.size / 3);
const imageSize = (image: ClipboardImage) => Math.max(encodedSize(image.file),
	image.parts?.reduce((sum, part) => sum + encodedSize(part), 0) ?? 0);
const tooLarge = "The pasted images are too large to submit together. Remove an image or paste a smaller one.";
export const IMAGE_COUNT_NOTICE = "A message can include up to 20 images. Each part counts as one image.";

export function imageCount(images: readonly ClipboardImage[]) {
	return images.reduce((count, image) => count + (image.parts?.length ?? 1), 0);
}

/** In-memory only, owned alongside the eligible field's existing text draft.
 * Preview URLs belong to the mounted thumbnails, not to this draft. */
export class ClipboardImageDraft {
	images: ClipboardImage[] = [];
	notice = "";
	private nextId = 0;

	add(files: readonly (File | ClipboardImage)[]) {
		const next = [...this.images];
		// The existing Next proxy limit also applies to /api/chat's JSON body.
		// Reserve room to switch back to every original. The complete request
		// including other channels is checked again after preparation.
		let size = next.reduce((sum, image) => sum + imageSize(image), 0);
		let count = imageCount(next);
		const notices = new Set<string>();
		for (const item of files) {
			// An opening handoff keeps the original and its explicit selection
			// together. IDs, like preview URLs, belong to the receiving editor.
			const image: ClipboardImage = { ...("file" in item ? item : { file: item }), id: ++this.nextId };
			const amount = image.parts?.length ?? 1;
			if (!image.file.size || !isSubmissionImageMimeType(image.file.type)) notices.add("Paste a PNG, JPEG, WebP, or GIF image.");
			else if (process.env.LH_RELEASE_PREFIX === "dsh-" && count + amount > LONG_IMAGE_MAX_PARTS) notices.add(IMAGE_COUNT_NOTICE);
			else if (size + imageSize(image) >= MAX_IMPORT_BODY_BYTES) notices.add(tooLarge);
			else { next.push(image); size += imageSize(image); count += amount; }
		}
		this.images = next;
		this.notice = [...notices].join("\n");
	}

	selectParts(source: ClipboardImage, parts?: readonly File[]): string | undefined {
		if (!this.images.includes(source)) return "The image is no longer in this draft.";
		if (parts === source.parts) return;
		if (parts && (parts.length < 2 || parts.some(file => !file.size || !isSubmissionImageMimeType(file.type)))) {
			return "Could not split this image. The original is still available.";
		}
		const next = this.images.map(image => image === source ? { id: image.id, file: image.file, parts } : image);
		if (imageCount(next) > LONG_IMAGE_MAX_PARTS) return IMAGE_COUNT_NOTICE;
		if (next.reduce((sum, image) => sum + imageSize(image), 0) >= MAX_IMPORT_BODY_BYTES) return tooLarge;
		this.images = next;
		this.notice = "";
	}

	remove(ids: ReadonlySet<number>) {
		this.images = this.images.filter(image => !ids.has(image.id));
		this.notice = "";
	}

	capture(onChange: () => void): ReturnType<CaptureClipboardSubmission> {
		const captured = this.images;
		return { files: captured.flatMap(image => image.parts ?? [image.file]), accepted: () => {
			// A learner can switch an attachment's mode after clicking Send.
			// Acknowledging the earlier representation must keep that new edit.
			const submitted = new Set(captured);
			this.remove(new Set(this.images.filter(image => submitted.has(image)).map(image => image.id)));
			onChange();
		} };
	}
}
