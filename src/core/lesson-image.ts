import type { ShowImageDetails } from "./contracts/chat.ts";

/** The delivered, session-owned image shown to the learner. A tool's input
 * or free-form text response does not establish that a picture was shown. */
export function isShowImageDetails(value: unknown): value is ShowImageDetails {
	const v = value as Partial<ShowImageDetails> | null | undefined;
	return (
		typeof v?.snapshotId === "string" &&
		/^[a-f0-9]{64}$/.test(v.snapshotId) &&
		(v.mimeType === "image/png" || v.mimeType === "image/jpeg") &&
		typeof v.path === "string" &&
		typeof v.width === "number" &&
		typeof v.height === "number" &&
		(v.caption === undefined || typeof v.caption === "string")
	);
}
