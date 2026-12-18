import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { LessonResult } from "../core/contracts/dsh-classroom.ts";
import type { CreatorTurn } from "../core/dsh-workspace.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { courses, requireCourse, validId } from "./dsh-workspaces.ts";
import { changed } from "./dsh-activity.ts";
import { lessonUsage } from "./dsh-questions.ts";
import { stores } from "./stores.ts";

interface Live { active: Map<string, CreatorTurn>; revisions: Map<string, number>; timers: Map<string, ReturnType<typeof setTimeout>> }
const shared = globalThis as typeof globalThis & { __lhDshInterlude?: Live };
const live = shared.__lhDshInterlude ??= { active: new Map<string, CreatorTurn>(), revisions: new Map<string, number>(), timers: new Map<string, ReturnType<typeof setTimeout>>() };
export const creatorRevisions = () => Object.fromEntries(live.revisions);
export const interludesRunning = () => Array.from(live.active.keys());
const filename = (id: string) => {
	requireCourse(validId(id), "课程编号无效。");
	return path.join(/* turbopackIgnore: true */ courses.folder, "creator", id + ".json");
};
function read(id: string): CreatorTurn[] {
	const location = filename(id);
	if (!fs.existsSync(location)) return [];
	const turns = JSON.parse(fs.readFileSync(location, "utf8")) as CreatorTurn[];
	requireCourse(Array.isArray(turns), "工作记录读取失败，已保留原件。");
	return turns;
}
function announce(id: string) {
	const timer = live.timers.get(id);
	if (timer) clearTimeout(timer);
	live.timers.delete(id);
	live.revisions.set(id, (live.revisions.get(id) ?? 0) + 1);
	changed();
}
function persist(id: string, turn: CreatorTurn) {
	const file = filename(id);
	const rows = read(id);
	const at = rows.findIndex(n => n.id === turn.id);
	if (at < 0) rows.push(turn); else rows[at] = turn;
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	writeFileAtomicSync(file, JSON.stringify(rows), { mode: 0o600 });
	announce(id);
}
export function creatorHistory(id: string) {
	const active = live.active.get(id);
	return read(id).map(t => active?.id === t.id ? active : t.status === "running" ? { ...t, status: "interrupted" as const } : t);
}
export function startCreator(id: string, owner: string, request: string, questionCallId?: string) {
	requireCourse(!live.active.has(id), "主代理正在处理上一轮请求。", 409);
	const turn: CreatorTurn = { id: randomUUID(), owner, request, time: Date.now(), status: "running", parts: [], questionCallId };
	live.active.set(id, turn);
	try { persist(id, turn); } catch (e) { live.active.delete(id); throw e; }
	return turn;
}
export function updateCreator(id: string, turn: CreatorTurn, parts: CreatorTurn["parts"]) {
	if (live.active.get(id) !== turn) return;
	turn.parts = parts;
	if (!live.timers.has(id)) live.timers.set(id, setTimeout(() => announce(id), 130));
}
export function endCreator(id: string, turn: CreatorTurn, result?: LessonResult) {
	if (live.active.get(id) !== turn) return;
	live.active.delete(id);
	const verified = result && result.suspendedOwnerId === turn.owner && result.receipt && "inputId" in result.receipt
		&& result.receipt.inputId === turn.id && (result.suspendedPractice
			? !turn.questionCallId && !result.batch.questions.length : result.batch.questions[0]?.owner.id === turn.owner);
	if (verified) {
		const parts: CreatorTurn["parts"] = [];
		for (const step of result.steps) for (const part of step.response.parts) {
			if (part.type === "text") parts.push({ type: "text", text: part.text });
			if (part.type === "reasoning") parts.push({ type: "thinking", thinking: part.text });
		}
		turn.parts = parts.length ? parts : [{ type: "text", text: result.text }];
	}
	turn.status = verified ? "completed" : "interrupted";
	persist(id, turn);
	if (verified) {
		const usage = lessonUsage(result, turn.owner);
		if (usage) stores.chatStore.appendTurnUsage(id, usage);
	}
}
/** On a restart, recover only a committed reply matched by both identifiers.
 * Unknown outcomes stay visible for review and never trigger a second call. */
export function recoverCreator(id: string, result: LessonResult) {
	if (!result.suspendedOwnerId || !result.receipt || !("inputId" in result.receipt) || live.active.has(id)) return;
	const inputId = result.receipt.inputId;
	const turn = read(id).find(t => t.id === inputId && t.owner === result.suspendedOwnerId);
	if (!turn || turn.status === "completed") return;
	live.active.set(id, turn);
	endCreator(id, turn, result);
}
