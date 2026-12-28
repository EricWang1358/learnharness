import type { RetestRef } from "./dsh-workspace.ts";

/** Keep requests and persisted batches free of preview, grade and draft data. */
export function retestRef({ course, id, questionVersion }: RetestRef): RetestRef {
	return { course, id, ...(questionVersion && { questionVersion }) };
}

// Shared exercise IDs are source-local. Two imported copies of a lesson
// can have identical IDs and versions but different desktop courses.
// Match the existing draft tuple. Older, unversioned rows use null as before.
export function retestKey({ course, id, questionVersion }: RetestRef): string {
	return JSON.stringify([course, id, questionVersion]);
}

export function selectedRetests<T extends RetestRef>(items: readonly T[], keys: ReadonlySet<string>): T[] {
	return items.filter(item => keys.has(retestKey(item)));
}
