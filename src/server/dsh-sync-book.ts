import type { History, Review } from "../../dsh-plugin/sync/schema.mjs";
import { withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import { teacherContext } from "../../dsh-plugin/sync/context.mjs";
import { classroomDesktop, courses, hashText, validId, type CourseDirectory, type CourseEntry, type SpaceIndex } from "./dsh-workspaces.ts";

export const desktopSource = (course: string) => hashText("desktop/" + course);
export const syncEnabled = (directory: CourseDirectory) =>
	directory.syncRoot !== undefined || (directory === courses && classroomDesktop());

export function boundCourse(book: Book, course: string, prefs: CourseEntry) {
	const source = book.bySource(desktopSource(course));
	if (source && prefs.syncId && prefs.syncId !== source) return;
	return source ?? prefs.syncId;
}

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
		const id = boundCourse(book, course, prefs);
		if (!id) return;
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

export function sharedRetestSnapshot(directory: CourseDirectory, course: string, index: SpaceIndex) {
	try {
		return useCourseBook(directory, course, (book, id) => book.retestSnapshot(id, desktopSource(course)), index);
	} catch { return; }
}

export function reviewState(directory: CourseDirectory, course: string, local: Record<string, Review>, bindings?: Record<string, string>, index?: SpaceIndex) {
	try {
		return useCourseBook(directory, course, (book, id) => book.reviewState(id, local, bindings), index);
	} catch { return; } // Preserve local work while the shared drive is offline.
}
