import fs from "node:fs";
import path from "node:path";
import { reviewBatchSize, validReview, type Book } from "../../dsh-plugin/sync/store.mjs";
import { locked } from "../../dsh-plugin/sync/busy.mjs";
import type { ChatRecord } from "../core/contracts/chat.ts";
import type { RetestAttempt, RetestOutcome } from "../core/dsh-workspace.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../store/atomic-write.ts";
import { CourseError, hashText, requireCourse, type CourseDirectory, type SpaceIndex } from "./dsh-workspaces.ts";
import { reviewState, sharedRetestSnapshot, syncEnabled, useCourseBook } from "./dsh-sync-book.ts";

type Attempts = Record<string, RetestAttempt>;
type Journal = {
	attempts: Attempts;
	pending: string[];
	superseded: string[];
	retained?: Record<string, RetestAttempt[]>;
	/** Optional for pre-upgrade files and desktop exercises whose IDs already include the full identity. */
	bindings?: Record<string, string>;
};
const attemptFile = (directory: CourseDirectory, course: string) =>
	path.join(/* turbopackIgnore: true */ directory.folder, "retest-" + hashText(course) + ".json");

export const validRetestId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{64}$/u.test(id);
const validOutcome = (value: unknown): value is RetestOutcome =>
	value === "independent" || value === "assisted" || value === "incorrect" || value === "skipped";
const validAnswer = (value: unknown) => value === undefined || (typeof value === "string" && value.length <= 32000);

/** One atomic file owns the latest attempt and its delivery marker. Old v1
 * files have no receipts, so reconcile them against the book on first use. */
export function retestJournal(directory: CourseDirectory, course: string): Journal {
	return loadJournal(directory, course, false);
}

// Reads can still show healthy neighboring answers. Writes, including
// delivery receipts, require the entire original journal to be valid.
function loadJournal(directory: CourseDirectory, course: string, readOnly: boolean): Journal {
	const file = attemptFile(directory, course);
	if (!fs.existsSync(file)) return { attempts: {}, pending: [], superseded: [] };
	try {
		const data = JSON.parse(fs.readFileSync(file, "utf8"));
		if (data?.version === 1 && data.attempts && typeof data.attempts === "object" && !Array.isArray(data.attempts)
			&& Object.entries(data.attempts).every(([id, a]) => validRetestId(id) && (readOnly || validReview(a)))) {
			const pending = data.pending === undefined ? Object.keys(data.attempts) : data.pending;
			const superseded = data.superseded === undefined ? [] : data.superseded;
			const validKeys = (ids: unknown): ids is string[] => Array.isArray(ids) &&
				ids.every(id => validRetestId(id) && Object.hasOwn(data.attempts, id));
			if (validKeys(pending) && validKeys(superseded)) {
				const waiting = new Set(pending);
				const retained = data.retained;
				const validHistory = retained === undefined || (retained && typeof retained === "object" && !Array.isArray(retained)
					&& Object.entries(retained).every(([id, rows]) => validRetestId(id) && Array.isArray(rows) && (readOnly || rows.every(validReview))));
				const bindings = data.bindings;
				const validBindings = bindings === undefined || (bindings && typeof bindings === "object" && !Array.isArray(bindings)
					&& Object.entries(bindings).every(([id, stamp]) => Object.hasOwn(data.attempts, id) && validRetestId(stamp)));
				if (validBindings && validHistory && !superseded.some(id => waiting.has(id))) {
					if (readOnly) {
						for (const [id, value] of Object.entries(data.attempts)) if (!validReview(value)) delete data.attempts[id];
						if (retained) for (const id of Object.keys(retained)) retained[id] = retained[id].filter(validReview);
					}
					return { attempts: data.attempts, pending: [...waiting], superseded, ...(retained && { retained }), ...(bindings && { bindings }) };
				}
			}
		}
	} catch { /* Do not overwrite unreadable local answers. */ }
	throw new CourseError("无法读取本课复测记录，原文件已保留。", 500);
}

function writeJournal(directory: CourseDirectory, course: string, journal: Journal) {
	fs.mkdirSync(directory.folder, { recursive: true, mode: 0o700 });
	writeFileAtomicSync(attemptFile(directory, course), JSON.stringify({ version: 1, ...journal }), { mode: 0o600 });
}

// Prefer newer evidence for display. Only book.review can decide whether
// an earlier pass is final or still awaiting correction.
function authoritative(local: RetestAttempt | undefined, shared: RetestAttempt) {
	return !local || shared.time >= local.time || (shared.outcome === "independent" && local.outcome !== "independent");
}

export function localRetests(directory: CourseDirectory, course: string): Attempts {
	const { attempts, superseded } = loadJournal(directory, course, true);
	for (const id of superseded) delete attempts[id];
	return attempts;
}

// A correction applies only to the exact withdrawn result, including
// locally delivered v1 copies which no longer have a pending marker.
function resolveRetests(directory: CourseDirectory, course: string, journal: Journal) {
	return mergeRetests(journal, reviewState(directory, course, journal.attempts, journal.bindings));
}

function mergeRetests(journal: Journal, shared: ReturnType<typeof reviewState>) {
	const hidden = new Set([...journal.superseded, ...(shared?.revoked ?? [])]);
	const attempts = { ...journal.attempts };
	for (const id of hidden) delete attempts[id];
	for (const [id, review] of Object.entries(shared?.reviews ?? {})) {
		if (authoritative(attempts[id], review)) attempts[id] = review;
	}
	return { attempts, hidden };
}

export function readRetests(directory: CourseDirectory, course: string): Attempts {
	return resolveRetests(directory, course, loadJournal(directory, course, true)).attempts;
}

// An old superseded marker does not establish the identity of the current
// exercise. Only its explicit detail view can show the displaced answer.
function retainedFor(journal: Journal, id: string, hidden: Set<string>, last?: RetestAttempt) {
	const rows = journal.retained?.[id] ?? [];
	const local = journal.attempts[id];
	if (!hidden.has(id) || !local || (last && sameAttempt(last, local)) || rows.some(row => sameAttempt(row, local))) return rows;
	return [...rows, local];
}

/** One request-local snapshot per course. Keep the journal lazy so a
 * damaged unrelated answer file does not block an unrelated filter. */
export function retestReader(directory: CourseDirectory, course: string, index: SpaceIndex) {
	let snapshot: ReturnType<typeof sharedRetestSnapshot> | null;
	const source = () => {
		if (snapshot === undefined) snapshot = sharedRetestSnapshot(directory, course, index) ?? null;
		return snapshot;
	};
	const resolve = () => {
		const journal = loadJournal(directory, course, true);
		const shared = snapshot === undefined
			? reviewState(directory, course, journal.attempts, journal.bindings, index)
			: snapshot?.resolve(journal.attempts, journal.bindings);
		return { journal, ...mergeRetests(journal, shared) };
	};
	return {
		questions: () => source()?.questions ?? [],
		read() { source(); return resolve().attempts; },
		history(id: string) {
			const { journal, attempts, hidden } = resolve();
			const last = attempts[id];
			const retained = retainedFor(journal, id, hidden, last);
			return { last, retained: retained.map(({ time, outcome, answer }) => ({ time, outcome, ...(answer !== undefined && { answer }) })) };
		},
	};
}

function sameAttempt(a: RetestAttempt, b: RetestAttempt) {
	return a.time === b.time && a.outcome === b.outcome && a.answer === b.answer;
}

/** No chat export is needed. Book.deliverReviews verifies the question in this
 * course, rechecks for competing writes under lock and returns the winner.
 * A crash before the second atomic write leaves a safe, idempotent retry. */
export function deliverRetests(directory: CourseDirectory, course: string, journal: Journal, book: Book, key: string, onBusy?: () => void) {
	const shared = book.reviews(key);
	const delivered = new Set<string>();
	// Do not hold a writer lock across the entire offline backlog. Only
	// committed groups can set local receipts. A missing or damaged item
	// stays pending without preventing delivery of neighboring answers.
	for (let start = 0; start < journal.pending.length; start += reviewBatchSize) {
		const group = journal.pending.slice(start, start + reviewBatchSize).map(id => ({
			key: id, value: journal.attempts[id]!, binding: journal.bindings?.[id],
		}));
		try {
			for (const [id, winner] of book.deliverReviews(key, group)) {
				if (winner) shared[id] = winner;
				else delete shared[id];
				delivered.add(id);
			}
		} catch (error) {
			if (locked(error)) onBusy?.();
			// A failed group cannot advance the durable delivery receipt.
			break;
		}
	}
	if (delivered.size) {
		// Another save might have superseded a pending answer while waiting
		// for the library. Never clear its marker with an earlier receipt.
		const current = retestJournal(directory, course);
		const pending = current.pending.filter(id => {
			const local = current.attempts[id]!;
			if (!delivered.has(id) || !sameAttempt(local, journal.attempts[id]!)
				|| current.bindings?.[id] !== journal.bindings?.[id]) return true;
			// Retain the original local evidence, but never resurrect it on
			// disconnect, nor copy a later withdrawn remote result locally.
			if (!shared[id] || !sameAttempt(local, shared[id])) current.superseded.push(id);
			return false;
		});
		if (pending.length !== current.pending.length) writeJournal(directory, course, { ...current, pending });
		journal.pending = pending;
	}
	return shared;
}

export function pendingRetestCount(directory: CourseDirectory, course: string) {
	if (syncEnabled(directory) && directory.read().courses[course]?.spaceId) return retestJournal(directory, course).pending.length;
}

/** Synchronous read/check/replace on the desktop server. Replaying a save
 * after a lost response has no effect, even with the old comparison token. */
export function saveRetest(directory: CourseDirectory, course: string, id: string, input: Record<string, unknown>, binding?: string): RetestAttempt {
	const { outcome, answer, expected } = input;
	requireCourse(validRetestId(id) && validOutcome(outcome) && validAnswer(answer)
		&& (expected == null || (typeof expected === "number" && expected >= 0 && Number.isSafeInteger(expected))), "复测结果无效。");
	const journal = retestJournal(directory, course);
	const { attempts, hidden } = resolveRetests(directory, course, journal);
	const last = attempts[id];
	let next: RetestAttempt;
	if (last?.outcome === outcome && last.answer === answer) {
		if (!journal.pending.includes(id)) return last;
		next = last;
	} else {
		requireCourse(last?.outcome !== "independent" && (expected === undefined || expected === (last?.time ?? null)),
			"这道题的复测结果已更新，请刷新后重试。", 409);
		next = { time: Math.max(Date.now(), (last?.time ?? 0) + 1), outcome, ...(typeof answer === "string" && { answer }) };
		requireCourse(validReview(next), "无法生成有效的复测时间，原文件已保留。", 409);
		const retained = retainedFor(journal, id, hidden, last);
		if (retained.length) (journal.retained ??= {})[id] = retained;
		if (binding) (journal.bindings ??= {})[id] = binding;
		else if (journal.bindings) delete journal.bindings[id];
		journal.attempts[id] = next;
		journal.superseded = journal.superseded.filter(key => key !== id);
		if (!journal.pending.includes(id)) journal.pending.push(id);
		writeJournal(directory, course, journal);
	}
	try {
		const winner = useCourseBook(directory, course, (book, key) => deliverRetests(directory, course, journal, book, key)[id]);
		if (winner && !journal.pending.includes(id)) return winner;
	} catch { /* The durable marker remains until a later refresh confirms delivery. */ }
	requireCourse(journal.pending.includes(id), "复测题目已变化，请刷新后核对本机记录。", 409);
	return next;
}

function sourceIdentity(record: ChatRecord) {
	return hashText(JSON.stringify([record.id, record.createdAt, record.messages?.[0]?.id ?? null]));
}

/** Guard the whole synchronous deletion batch before graph or job cleanup.
 * A retained binding prevents re-import. Only confirmed unlinks retire retries.
 * Keep a failed cleanup fenced across restarts, without modifying the journal. */
export function prepareRetestDeletion(directory: CourseDirectory, chats: { getChat(id: string): ChatRecord | null }, ids: readonly string[]) {
	const existing = directory.read();
	const guards = new Map<string, string>();
	for (const id of ids) {
		if (!existing.courses[id]?.spaceId || existing.retiredRetests?.[id]) continue;
		const record = chats.getChat(id);
		requireCourse(record?.id === id, "无法确认课程，未执行删除。", 409);
		guards.set(id, sourceIdentity(record));
	}
	if (guards.size) directory.edit(index => {
		const retired = index.retiredRetests ??= {};
		requireCourse(typeof retired === "object" && !Array.isArray(retired), "无法确认课程，未执行删除。", 409);
		for (const [id, marker] of guards) retired[id] = marker;
	});
	return {
		removed(id: string) {
			guards.delete(id);
			try { clearRetests(directory, id); }
			catch (error) { console.warn("[retest] Could not remove the deleted course's retry data", error); }
		},
		rollback() {
			if (guards.size) resumeRetests(directory, guards);
		},
	};
}

function resumeRetests(directory: CourseDirectory, guards: ReadonlyMap<string, string>) {
	return directory.edit(index => {
		const retired = index.retiredRetests;
		if (!retired) return false;
		let resumed = false;
		for (const [id, marker] of guards) {
			if (retired[id] !== marker) continue;
			delete retired[id];
			resumed = true;
		}
		if (!Object.keys(retired).length) delete index.retiredRetests;
		return resumed;
	});
}

export function restoredRetests(directory: CourseDirectory, course: string, marker: string, record: ChatRecord | null) {
	if (!record || record.id !== course || !record.createdAt || !Array.isArray(record.messages) || sourceIdentity(record) !== marker) return false;
	// A matching empty shell alone cannot authorize delivery of a leftover journal.
	if (!record.messages.length && fs.lstatSync(attemptFile(directory, course), { throwIfNoEntry: false })) return false;
	return resumeRetests(directory, new Map([[course, marker]]));
}

export function clearRetests(directory: CourseDirectory, course: string) {
	const file = attemptFile(directory, course);
	fs.rmSync(file, { force: true });
	removeLeftoverTemps(file);
}
