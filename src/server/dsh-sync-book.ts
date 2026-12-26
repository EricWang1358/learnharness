import type { Attempt, History, Review } from "../../dsh-plugin/sync/schema.mjs";
import { withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import { teacherContext } from "../../dsh-plugin/sync/context.mjs";
import { classroomDesktop, courses, hashText, validId, type CourseDirectory, type SpaceIndex } from "./dsh-workspaces.ts";

export const desktopSource = (course: string) => hashText("desktop/" + course);
export const syncEnabled = (directory: CourseDirectory) =>
	directory.syncRoot !== undefined || (directory === courses && classroomDesktop());

/** Resolve the course via the host's own registry. Never pass a path, database
 * key or external session ID from the renderer to the filesystem. */
export function useCourseBook<T>(directory: CourseDirectory, course: string, fn: (book: Book, id: string) => T,
	index?: SpaceIndex): T | undefined {
	if (!syncEnabled(directory) || !validId(course)) return;
	const state = index ?? directory.read();
	const prefs = state.courses[course];
	const space = state.spaces.find(s => s.id === prefs?.spaceId);
	if (!prefs || !space || state.moving?.[course]) return;
	return withBook(space.root, book => {
		const source = book.bySource(desktopSource(course));
		const id = source ?? prefs.syncId;
		if (!id || (source && prefs.syncId && prefs.syncId !== source)) return;
		return fn(book, id);
	}, directory.syncRoot);
}

export function sharedHistory(directory: CourseDirectory, course: string, index?: SpaceIndex): History | undefined {
	try {
		return useCourseBook(directory, course, (book, id) => book.view(id, desktopSource(course)), index);
	} catch { return; } // Disconnected drives and busy databases never block a local lesson.
}

export function sharedTeacherContext(course: string) {
	try { return teacherContext(sharedHistory(courses, course)); } catch { return ""; }
}

export function sharedAttempts(directory: CourseDirectory, course: string, index?: SpaceIndex): Attempt[] {
	return sharedHistory(directory, course, index)?.attempts ?? [];
}

export function reviewIndex(directory: CourseDirectory, course: string): Record<string, Review> {
	try {
		return useCourseBook(directory, course, (book, id) => book.reviews(id)) ?? {};
	} catch { return {}; }
}
