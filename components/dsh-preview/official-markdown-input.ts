/** Presentation bound, not an authorization check or a file-size policy. */
export const MAX_OFFICIAL_MARKDOWN_PREVIEW_BYTES = 32 * 1024;

export function decodeOfficialMarkdownPreview(bytes: Uint8Array): string | null {
	try {
		if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) ||
			bytes.byteLength > MAX_OFFICIAL_MARKDOWN_PREVIEW_BYTES) return null;
		const text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
		return text.includes("\u0000") ? null : text;
	} catch {
		return null;
	}
}
