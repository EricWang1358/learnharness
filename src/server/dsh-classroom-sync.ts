import fs from "node:fs";
import type { NoteCache } from "../../dsh-plugin/sync/note-index.mjs";
import { inspectClassroomFiles, publishClassroomNotes, scope } from "./dsh-classroom-files.ts";
import { checkWriter, withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import { locked, retryBusy } from "../../dsh-plugin/sync/busy.mjs";
import type { Summary } from "../../dsh-plugin/sync/schema.mjs";
import type { ChatRecord } from "../core/contracts/chat.ts";
import type { LearningSpace } from "../core/dsh-workspace.ts";
import { creatorHistory } from "./dsh-interlude.ts";
import { deliverRetests, restoredRetests, retestJournal } from "./dsh-retest-store.ts";
import { boundCourse, desktopSource, syncEnabled } from "./dsh-sync-book.ts";
import { desktopProjection } from "./dsh-sync-projection.ts";
import { stores } from "./stores.ts";
import { courses, folderTitle, resolveMember, validId, type CourseDirectory, type CourseEntry, type SpaceIndex } from "./dsh-workspaces.ts";

type Source = {
	getChat(id: string): ChatRecord | null;
	createChat(title: string, kind?: "practice"): ChatRecord;
	deleteChat(id: string): boolean;
};
type Result = {
	versions: Record<string, string>; added: number; unavailable: number;
	pendingRetests: Record<string, number>;
	/** No trusted count exists for these journals. Never send answers or filesystem paths. */
	unavailableRetests: string[];
	retiredRetests: string[];
};
type HostCourse = [string, CourseEntry];

function location(space: LearningSpace, id: string, prefs: CourseEntry, title: string) {
	if (prefs.folder) return space.output + "/" + prefs.folder;
	if (prefs.syncDirectory) return prefs.syncDirectory;
	// A practice session may never create a notebook. Give it a stable
	// address without reserving, creating or adopting a real directory.
	const name = Array.from(folderTitle(title).replace(/^\.+/u, "")).slice(0, 50).join("") || "课程";
	return space.output + "/" + name + "-" + desktopSource(id).slice(0, 10);
}

// Native files are the authority. Cache only file signatures; no credential,
// prompt or transcript content survives in the coordinator between requests.
export class ClassroomSync {
	private readonly published = new Map<string, { token: string; id: string; hash?: string; revision?: number }>();
	private readonly notes = new Map<string, Map<string, NoteCache>>();
	private tail = Promise.resolve();
	private readonly recovering = new Set<string>();
	constructor(private readonly directory: CourseDirectory, private readonly chats: Source) {}

	private export(book: Book, space: LearningSpace, [course, prefs]: HostCourse,
		stamp?: string, sources?: ReturnType<Book["desktopIndex"]>) {
		const source = desktopSource(course);
		const row = sources?.get(source);
		const known = sources ? row?.course : book.bySource(source);
		const id = known ?? prefs.syncId;
		if (known && prefs.syncId && known !== prefs.syncId) return;
		const token = stamp && JSON.stringify([stamp, scope(space), prefs.folder, prefs.syncDirectory, prefs.syncId, !!prefs.retestBatch]);
		const old = this.published.get(course);
		// Empty imported shells have no desktop source. They can skip the
		// native read only while the binding and that absence are both stable.
		// A restored v1 book may contain the right bytes but an earlier
		// high-water mark. Replay the native file before trusting that cache.
		if (token && id && old?.token === token && old.id === id && old.hash === row?.hash &&
			(old.revision === undefined || (row && row.revision >= old.revision))) return id;
		this.published.delete(course);
		const record = this.chats.getChat(course);
		if (!record || record.id !== course) return null;
		const address = location(space, course, prefs, record.title);
		const alias = book.byPath(address);
		if (id && alias && alias !== id) return id;
		if (!record.messages.length && !record.tree?.nodes.length && !record.sideChats?.length) {
			if (token && id && alias === id && !row) this.published.set(course, { token, id });
			return id ?? alias;
		}
		const side = this.directory === courses ? creatorHistory(course) : [];
		const submission = desktopProjection(record, address, {}, side);
		if (!submission) return id;
		// Replaying a saved question in a practice batch cannot add it back
		// into the mistake picker. Its result belongs to the original source.
		if (prefs.retestBatch) submission.attempts = [];
		const published = book.publishDesktop(submission, prefs.syncId);
		if (token && published.hash) this.published.set(course, { token, id: published.course, hash: published.hash, revision: submission.revision });
		return published.course;
	}

	private import(space: LearningSpace, list: Summary[], result: Result) {
		if (!list.length) return;
		const created: string[] = [];
		try {
			this.directory.edit(index => {
				if (!index.spaces.some(s => scope(s) === scope(space))) return;
				const linked = new Set(Object.values(index.courses).filter(c => c.spaceId === space.id).map(c => c.syncId));
				for (const item of list) {
					if (linked.has(item.id)) continue;
					linked.add(item.id);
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

	/** Serialize overlapping windows. A refresh starts with current native
	 * files even if another request was still reconciling when it arrived. */
	refresh(exportOnly = false, force = false): Promise<Result> {
		return this.enqueue(exportOnly, force);
	}

	private enqueue(exportOnly: boolean, force: boolean, only?: string): Promise<Result> {
		const start = () => this.reconcile(exportOnly, force, only);
		const response = this.tail.then(start);
		this.tail = response.then(() => {}, () => {});
		return response;
	}

	// One bounded retry chain per workspace. Do not retain the failed snapshot,
	// repeat a teacher turn, or restore a removed/moved workspace on unlock.
	private recover(space: LearningSpace) {
		const key = scope(space);
		if (this.recovering.has(key)) return;
		this.recovering.add(key);
		void Promise.resolve().then(() => retryBusy(() => {
			const index = this.directory.read();
			if (!index.spaces.some(s => scope(s) === key) ||
				Object.values(index.moving ?? {}).some(m => m.space === space.id)) return false;
			checkWriter(space.root, this.directory.syncRoot);
			return true;
		})).then(async ready => {
			if (ready) await this.enqueue(true, false, key);
		}).catch(() => { /* Native messages and the durable review journal remain authoritative. */ })
			.finally(() => this.recovering.delete(key));
	}

	private async reconcile(exportOnly: boolean, force: boolean, only?: string): Promise<Result> {
		const result: Result = { versions: {}, added: 0, unavailable: 0, pendingRetests: {}, unavailableRetests: [], retiredRetests: [] };
		if (!syncEnabled(this.directory)) return result;
		const initial = this.directory.read();
		const roots = new Set(initial.spaces.map(scope));
		for (const key of this.notes.keys()) if (!roots.has(key)) this.notes.delete(key);
		for (const id of this.published.keys()) if (!initial.courses[id]?.spaceId) this.published.delete(id);
		const fail = () => { result.unavailable++; };
		for (const space of initial.spaces) {
			if (only && scope(space) !== only) continue;
			const unavailable = (error: unknown) => {
				if (locked(error)) this.recover(space);
				fail();
			};
			const entries = (index: SpaceIndex) => Object.entries(index.courses).filter(([id, prefs]) => prefs.spaceId === space.id && validId(id));
			const active = (index: SpaceIndex) => index.spaces.some(item => scope(item) === scope(space)) &&
				!Object.values(index.moving ?? {}).some(m => m.space === space.id);
			const files = active(initial) && await inspectClassroomFiles(this.directory, space, entries(initial).map(([id]) => id), fail, initial.retiredRetests);
			// An edit or registered move may have completed during async I/O.
			// Re-resolve ownership before exporting and before each note batch.
			const registered = this.directory.read();
			const local = entries(registered);
			const waiting = new Map<string, ReturnType<typeof retestJournal>>();
			const retired = new Set<string>();
			for (const [id] of local) {
				const marker = registered.retiredRetests?.[id];
				if (marker) {
					let restored = false;
					try { restored = !!files && files.restored.has(id) && restoredRetests(this.directory, id, marker, this.chats.getChat(id)); }
					catch { fail(); }
					if (!restored) {
						retired.add(id);
						result.retiredRetests.push(id);
						continue;
					}
				}
				try {
					const journal = retestJournal(this.directory, id);
					if (!journal.pending.length) continue;
					waiting.set(id, journal);
					result.pendingRetests[id] = journal.pending.length;
				} catch {
					result.unavailableRetests.push(id);
					fail();
				}
			}
			if (!files || !active(registered)) continue;
			const confirm = () => {
				if (!active(this.directory.read())) throw new Error("工作区已更改，请刷新。");
			};
			const read = <T,>(fn: (book: Book) => T) => withBook(space.root, fn, this.directory.syncRoot);
			try {
				const mapped = read(book => {
					const map = new Map<string, string>();
					const sources = book.desktopIndex();
					for (const entry of local) {
						const [id, prefs] = entry;
						const known = sources.get(desktopSource(id));
						if (known) map.set(known.course, id);
						if (prefs.syncId) map.set(prefs.syncId, id);
						if (retired.has(id)) continue;
						try {
							const key = this.export(book, space, entry, force ? undefined : files.chats.get(id), sources);
							// Reuse the native export read. A temporary absence preserves the
							// pending file and never creates a permanent retirement marker.
							if (key === null && waiting.has(id)) { fail(); continue; }
							if (key) map.set(key, id);
						} catch (error) { unavailable(error); continue; }
						const journal = waiting.get(id);
						if (!journal) continue;
						try {
							const key = boundCourse(book, id, prefs);
							if (key) deliverRetests(this.directory, id, journal, book, key, () => this.recover(space));
							if (journal.pending.length) {
								result.pendingRetests[id] = journal.pending.length;
								fail();
							} else delete result.pendingRetests[id];
						} catch (error) { unavailable(error); }
					}
					return map;
				});
				const key = scope(space);
				const stamps = await publishClassroomNotes(this.directory, space, files, this.notes.get(key), force, confirm, fail);
				const latest = this.directory.read();
				if (!active(latest)) { fail(); continue; }
				this.notes.set(key, stamps);
				const incoming = read(book => {
					// Reserve every native binding, even a removed chat. Recheck
					// assignments made by other windows during note publication.
					for (const [id, prefs] of entries(latest)) {
						if (prefs.syncId) mapped.set(prefs.syncId, id);
						else if (prefs.folder) {
							const alias = book.byPath(space.output + "/" + prefs.folder);
							if (alias) mapped.set(alias, id);
						}
					}
					return book.list().filter(item => {
						const id = mapped.get(item.id);
						if (id) {
							if (latest.courses[id]?.spaceId === space.id && item.channels.some(c => c !== "desktop"))
								result.versions[id] = item.version;
							return false;
						}
						return item.channels.includes("plugin") || item.channels.includes("notes");
					});
				});
				if (!exportOnly) this.import(space, incoming, result);
			} catch (error) { unavailable(error); }
		}
		return result;
	}

	publish(course: string) {
		if (!syncEnabled(this.directory)) return;
		try {
			const index = this.directory.read();
			const prefs = index.courses[course];
			const space = index.spaces.find(s => s.id === prefs?.spaceId);
			if (!prefs || !space || index.moving?.[course] || index.retiredRetests?.[course]) return;
			this.published.delete(course);
			try {
				withBook(space.root, book => this.export(book, space, [course, prefs]), this.directory.syncRoot);
			} catch (error) {
				if (locked(error)) this.recover(space);
			}
		} catch { /* The next refresh retries from the unmodified native file. */ }
	}
}

let live: ClassroomSync | undefined;
export function classroomSync() {
	return live ??= new ClassroomSync(courses, stores.chatStore);
}
