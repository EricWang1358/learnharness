import type { History } from "./schema.mjs";
/** A selection projects only question fields within a fixed limit, or reports that the question is unavailable.
 * The legacy selectionOnly flag still suppresses ordinary history when no selection is provided. */
export function teacherContext(history?: History, selection?: string, selectionOnly?: boolean): string;
/** DSH ordinary continuation. Requires a book view with forLesson enabled. */
export function lessonContext(history?: History): string;
