import fs from "node:fs";
import path from "node:path";
import type { RetestAttempt, RetestOutcome } from "../core/dsh-workspace.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../store/atomic-write.ts";
import { CourseError, hashText, requireCourse, type CourseDirectory } from "./dsh-workspaces.ts";
import { reviewIndex, useCourseBook } from "./dsh-sync-book.ts";

type Attempts = Record<string, RetestAttempt>;
const attemptFile = (directory: CourseDirectory, course: string) =>
	path.join(/* turbopackIgnore: true */ directory.folder, "retest-" + hashText(course) + ".json");

export const validRetestId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{64}$/u.test(id);
const validOutcome = (value: unknown): value is RetestOutcome =>
	value === "independent" || value === "assisted" || value === "incorrect" || value === "skipped";
const validAnswer = (value: unknown) => value === undefined || (typeof value === "string" && value.length <= 32000);
function validAttempt(value: unknown): value is RetestAttempt {
	if (!value || typeof value !== "object") return false;
	const a = value as Partial<RetestAttempt>;
	return Number.isSafeInteger(a.time) && validOutcome(a.outcome) && validAnswer(a.answer);
}

/** Store only the latest retry per source occurrence. Questions, grades and
 * solutions always come from live session evidence, never from this file. */
export function localRetests(directory: CourseDirectory, course: string): Attempts {
	const file = attemptFile(directory, course);
	if (!fs.existsSync(file)) return {};
	try {
		const data = JSON.parse(fs.readFileSync(file, "utf8"));
		if (data?.version === 1 && data.attempts && typeof data.attempts === "object" && !Array.isArray(data.attempts)
			&& Object.entries(data.attempts).every(([id, a]) => validRetestId(id) && validAttempt(a))) return data.attempts;
	} catch { /* Do not overwrite unreadable local answers. */ }
	throw new CourseError("无法读取本课复测记录，原文件已保留。", 500);
}

export function readRetests(directory: CourseDirectory, course: string): Attempts {
	const result = localRetests(directory, course);
	for (const [id, review] of Object.entries(reviewIndex(directory, course))) {
		const local = result[id];
		if (!local || (local.outcome !== "independent" && (review.outcome === "independent" || review.time >= local.time))) result[id] = review;
	}
	return result;
}

/** Synchronous read/check/replace on the desktop server. Replaying a save
 * after a lost response has no effect, even with the old comparison token. */
export function saveRetest(directory: CourseDirectory, course: string, id: string, input: Record<string, unknown>): RetestAttempt {
	const { outcome, answer, expected } = input;
	requireCourse(validRetestId(id) && validOutcome(outcome) && validAnswer(answer)
		&& (expected == null || Number.isSafeInteger(expected)), "复测结果无效。");
	const attempts = readRetests(directory, course);
	const last = attempts[id];
	if (last?.outcome === outcome && last.answer === answer) return last;
	requireCourse(last?.outcome !== "independent" && (expected === undefined || expected === (last?.time ?? null)),
		"这道题的复测结果已更新，请刷新后重试。", 409);
	const next = { time: Math.max(Date.now(), (last?.time ?? 0) + 1), outcome, ...(typeof answer === "string" && { answer }) };
	const local = localRetests(directory, course);
	local[id] = next;
	fs.mkdirSync(directory.folder, { recursive: true, mode: 0o700 });
	writeFileAtomicSync(attemptFile(directory, course), JSON.stringify({ version: 1, attempts: local }), { mode: 0o600 });
	try {
		return useCourseBook(directory, course, (book, key) => book.review(key, id, next)) ?? next;
	} catch { /* The next successful export also carries any unsynced local reviews. */ }
	return next;
}

export function clearRetests(directory: CourseDirectory, course: string) {
	const file = attemptFile(directory, course);
	fs.rmSync(file, { force: true });
	removeLeftoverTemps(file);
}
