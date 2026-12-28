import fs from "node:fs";
import path from "node:path";
import { withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { Summary } from "../../dsh-plugin/sync/schema.mjs";
import type { ChatRecord } from "../core/contracts/chat.ts";
import type { LearningSpace } from "../core/dsh-workspace.ts";
import { creatorHistory } from "./dsh-interlude.ts";
import { deliverRetests, retestJournal } from "./dsh-retest-store.ts";
import { boundCourse, desktopSource, syncEnabled } from "./dsh-sync-book.ts";
import { desktopProjection } from "./dsh-sync-projection.ts";
import { stores } from "./stores.ts";
import { courses, folderTitle, resolveMember, validId, type CourseDirectory, type CourseEntry } from "./dsh-workspaces.ts";

type Source = {
	getChat(id: string): ChatRecord | null;
	createChat(title: string, kind?: "practice"): ChatRecord;
	deleteChat(id: string): boolean;
};
type Result = { versions: Record<string, string>; added: number; unavailable: number; pendingRetests: Record<string, number> };
type HostCourse = [string, CourseEntry];

function location(space: LearningSpace, id: string, prefs: CourseEntry, title: string) {
	if (prefs.folder) return space.output + "/" + prefs.folder;
	if (prefs.syncDirectory) return prefs.syncDirectory;
	// A practice session may never create a notebook. Give it a stable
	// address without reserving, creating or adopting a real directory.
	const name = Array.from(folderTitle(title).replace(/^\.+/u, "")).slice(0, 50).join("") || "课程";
	return space.output + "/" + name + "-" + desktopSource(id).slice(0, 10);
}

function signature(file: string) {
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	return stat && [stat.mtimeMs, stat.size, stat.ino];
}

// Native files are the authority. Cache only file signatures; no credential,
// prompt or transcript content survives in the coordinator between requests.
export class ClassroomSync {
	private readonly published = new Map<string, string>();
	constructor(private readonly directory: CourseDirectory, private readonly chats: Source) {}

	private export(book: Book, space: LearningSpace, [course, prefs]: HostCourse) {
		const source = desktopSource(course);
		const known = book.bySource(source);
		const id = known ?? prefs.syncId;
		if (known && prefs.syncId && known !== prefs.syncId) return;
		const file = (dir: string, name: string) => path.join(/* turbopackIgnore: true */ this.directory.folder, dir, name + ".json");
		const chat = signature(file("../chats", course));
		const token = JSON.stringify([chat, signature(file("creator", course)),
			space.root, space.output, prefs.folder, prefs.syncDirectory, prefs.syncId]);
		if (chat && id && this.published.get(course) === token) return id;
		const record = this.chats.getChat(course);
		if (!record || record.id !== course) return id;
		const address = location(space, course, prefs, record.title);
		const alias = book.byPath(address);
		if (id && alias && alias !== id) return id;
		if (!record.messages.length && !record.tree?.nodes.length && !record.sideChats?.length) return id ?? alias;
		const side = this.directory === courses ? creatorHistory(course) : [];
		const submission = desktopProjection(record, address, {}, side);
		if (!submission) return id;
		// Replaying a saved question in a practice batch cannot add it back
		// into the mistake picker. Its result belongs to the original source.
		if (prefs.retestBatch) submission.attempts = [];
		const published = book.publish(submission, prefs.syncId);
		if (chat) this.published.set(course, token);
		return published;
	}

	private import(space: LearningSpace, list: Summary[], result: Result) {
		if (!list.length) return;
		const created: string[] = [];
		try {
			this.directory.edit(index => {
				if (!index.spaces.some(s => s.id === space.id && s.root === space.root)) return;
				for (const item of list) {
					if (Object.values(index.courses).some(c => c.spaceId === space.id && c.syncId === item.id)) continue;
					const record = this.chats.createChat(item.title, item.kind === "practice" ? "practice" : undefined);
					created.push(record.id);
					// The shell retains a native empty transcript. Never forge tool calls,
					// steps, permissions or model selections to reconstruct foreign turns.
					const prefs: CourseEntry = { spaceId: space.id, syncId: item.id, syncDirectory: item.directory,
						mode: item.kind === "practice" ? "create" : "learn", permission: "read-only", notes: false };
					const slash = item.directory.lastIndexOf("/");
					if (item.channels.includes("notes") && item.directory.slice(0, slash) === space.output) {
						try {
							const folder = resolveMember(space, item.directory, { directory: true });
							if (fs.existsSync(folder)) prefs.folder = item.directory.slice(slash + 1);
						} catch { /* keep an independent read-only shell */ }
					}
					index.courses[record.id] = prefs;
					result.versions[record.id] = item.version;
				}
			});
			result.added += created.length;
		} catch (error) {
			for (const id of created) this.chats.deleteChat(id);
			throw error;
		}
	}

	/** Run once after startup and on focus/settle. All operations are local;
	 * even an entirely archived DSH workspace can receive its library. */
	refresh(exportOnly = false): Result {
		const result: Result = { versions: {}, added: 0, unavailable: 0, pendingRetests: {} };
		if (!syncEnabled(this.directory)) return result;
		const index = this.directory.read();
		for (const space of index.spaces) {
			const entries = Object.entries(index.courses).filter(([id, prefs]) => prefs.spaceId === space.id && validId(id));
			// Count local work even if opening the shared book fails. Avoid
			// retaining answers between refreshes or sending them to the UI.
			const waiting = new Map<string, ReturnType<typeof retestJournal>>();
			for (const [id] of entries) {
				try {
					const journal = retestJournal(this.directory, id);
					if (!journal.pending.length) continue;
					waiting.set(id, journal);
					result.pendingRetests[id] = journal.pending.length;
				} catch { result.unavailable++; }
			}
			if (Object.values(index.moving ?? {}).some(m => m.space === space.id)) continue;
			try {
				const incoming = withBook(space.root, book => {
					const mapped = new Map<string, string>();
					for (const entry of entries) {
						const [id, prefs] = entry;
						try {
							const key = this.export(book, space, entry);
							if (key) mapped.set(key, id);
						} catch { result.unavailable++; }
						if (prefs.syncId) mapped.set(prefs.syncId, id);
						const journal = waiting.get(id);
						if (!journal) continue;
						// Imported shells have no desktop transcript. Only the
						// registered identity may receive their queued answers.
						try {
							const key = boundCourse(book, id, prefs);
							if (key) deliverRetests(this.directory, id, journal, book, key);
							if (journal.pending.length) {
								result.pendingRetests[id] = journal.pending.length;
								result.unavailable++;
							} else delete result.pendingRetests[id];
						} catch { result.unavailable++; }
					}
					for (const output of new Set([space.output, "DSHLearn"])) {
						try {
							for (const note of book.scanNotes(output, () => { result.unavailable++; })) {
								try { book.publish(note); }
								catch (error) {
									result.unavailable++;
									// A failed file verification is local to this source. A busy
									// database, however, cannot accept the rest of this batch.
									const code = (error as { errcode?: number })?.errcode;
									if (code === 5 || code === 6) break;
								}
							}
						} catch { result.unavailable++; }
					}
					// Also reserve removed native bindings. Deleting a local session must
					// not resurrect it as a duplicate from its remaining notebook.
					for (const [id, prefs] of entries) {
						const key = book.bySource(desktopSource(id)) ?? (prefs.folder && book.byPath(space.output + "/" + prefs.folder));
						if (key) mapped.set(key, id);
					}
					return book.list().filter(item => {
						const id = mapped.get(item.id);
						if (id) {
							if (item.channels.some(c => c !== "desktop")) result.versions[id] = item.version;
							return false;
						}
						return item.channels.includes("plugin") || item.channels.includes("notes");
					});
				}, this.directory.syncRoot);
				if (!exportOnly) this.import(space, incoming, result);
			} catch { result.unavailable++; }
		}
		return result;
	}

	publish(course: string) {
		if (!syncEnabled(this.directory)) return;
		try {
			const index = this.directory.read();
			const prefs = index.courses[course];
			const space = index.spaces.find(s => s.id === prefs?.spaceId);
			if (!prefs || !space || index.moving?.[course]) return;
			this.published.delete(course);
			withBook(space.root, book => this.export(book, space, [course, prefs]), this.directory.syncRoot);
		} catch { /* The next refresh retries from the unmodified native file. */ }
	}
}

let live: ClassroomSync | undefined;
export function classroomSync() {
	return live ??= new ClassroomSync(courses, stores.chatStore);
}
