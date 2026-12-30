import { lstat } from "node:fs/promises";
import path from "node:path";
import { inspectNotes, notePlan, noteBatches, confirmNotes, inspectNativeFiles,
	type NoteCache, type NoteInspection } from "../../dsh-plugin/sync/note-index.mjs";
import { withBook } from "../../dsh-plugin/sync/store.mjs";
import { locked, retryBusy } from "../../dsh-plugin/sync/busy.mjs";
import type { LearningSpace } from "../core/dsh-workspace.ts";
import type { CourseDirectory } from "./dsh-workspaces.ts";

export type FileScan = {
	chats: Map<string, string>;
	restored: Set<string>;
	notes: Map<string, NoteInspection>;
};

// Filesystem work is asynchronous. Do not hold a SQLite transaction while
// waiting for the filesystem or retain any chat, note or credential bytes.
export async function inspectClassroomFiles(directory: CourseDirectory, space: LearningSpace, ids: string[], fail: () => void,
	retired?: Record<string, string>) {
	const chats = new Map<string, string>();
	const restored = new Set<string>();
	const notes = new Map<string, NoteInspection>();
	let next = 0;
	const file = (dir: string, id: string) => path.join(/* turbopackIgnore: true */ directory.folder, dir, id + ".json");
	const probe = async () => {
		while (next < ids.length) {
			const id = ids[next++]!;
			// A removed chat needs only a presence probe. Read its identity only
			// if a regular native file has actually reappeared.
			if (retired?.[id]) {
				try { if ((await lstat(file("../chats", id))).isFile()) restored.add(id); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail(); }
				continue;
			}
			try {
				const stamp = await inspectNativeFiles(file("../chats", id), file("creator", id));
				if (stamp) chats.set(id, stamp);
			} catch { /* A failed probe cannot skip the authoritative native read. */ }
		}
	};
	const inspect = async (output: string) => {
		try { notes.set(output, await inspectNotes(space.root, output, undefined, fail)); }
		catch { fail(); }
	};
	await Promise.all([
		...Array.from({ length: Math.min(ids.length, 12) }, probe),
		...[...new Set([space.output, "DSHLearn"])].map(inspect),
	]);
	return { chats, notes, restored };
}

export const scope = (space: LearningSpace) => JSON.stringify([space.id, space.root, space.output]);

// Each turn handles at most eight folders and 512 KiB, except that a
// larger pair runs alone. Each source has its own rollback boundary.
export async function publishClassroomNotes(
	directory: CourseDirectory, space: LearningSpace, files: FileScan, previous: Map<string, NoteCache> | undefined,
	force: boolean, confirm: () => void, fail: () => void,
) {
	const next = new Map<string, NoteCache>();
	let busy = false;
	for (const [output, inspection] of files.notes) {
		confirm();
		const plan = withBook(space.root, book =>
			notePlan(inspection, book.noteIndex(output), previous?.get(output), force, fail), directory.syncRoot);
		for (const batch of noteBatches(plan.dirty)) {
			if (busy) { batch.forEach(fail); continue; }
			confirm();
			try {
				const results = await retryBusy(() => {
					confirm();
					return withBook(space.root, book => book.publishNoteBatch(batch.map(item => item.directory)), directory.syncRoot);
				});
				await confirmNotes(batch, results, plan.next, fail);
			} catch (error) {
				busy = locked(error);
				batch.forEach(fail);
			}
		}
		next.set(output, plan.next);
	}
	return next;
}
