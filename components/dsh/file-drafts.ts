import { movedPath, type FolderChange, type WorkspaceFile } from "@/src/core";

export type Edit = { base: WorkspaceFile; text: string };
export const drafts = new Map<string, Edit>();
// A manual review belongs to this exact window-local file draft, not to its save payload.
export const reconciliationDrafts = new WeakMap<Edit, { revision: string; text: string }>();

/** Carry both the edit and the merge base over a confirmed directory move. */
export function moveDrafts(change: FolderChange) {
	for (const [key, doc] of [...drafts]) {
		if (key !== change.course + "/" + doc.base.path) continue;
		const path = movedPath(doc.base.path, change);
		if (path === doc.base.path) continue;
		drafts.set(change.course + "/" + path, { ...doc, base: { ...doc.base, path } });
		drafts.delete(key);
	}
}
