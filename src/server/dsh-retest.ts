import type { ChatRecord } from "../core/contracts/chat.ts";
import { readContentSpans, recoverDocumentLayout } from "../core/content-reader.ts";
import type { RetestAttempt, RetestCandidate, RetestDetail, RetestItem, RetestPage, RetestQuestion, RetestReason, RetestRef } from "../core/dsh-workspace.ts";
import { PRACTICE_PROBLEM_TOOL } from "../core/native-messages.ts";
import { toolQuestionKind } from "../core/pending.ts";
import { isPracticeFillBlank, parsePracticeOptions, practicePreview } from "../core/practice-options.ts";
import { isSnapshotId, type ProblemAttachment } from "../core/practice-problems.ts";
import { isCorrect, normalizeOptions, resolveCorrect } from "../core/question-core.ts";
import { retestRef } from "../core/retest-ref.ts";
import { projectSessionEvidence, type SessionEvidenceEvent } from "../core/session-evidence.ts";
import { parseExplainInput, parseQuizInput } from "../core/tool-parts.ts";
import { pendingRetestCount, retestReader, saveRetest, validRetestId } from "./dsh-retest-store.ts";
import type { Attempt } from "../../dsh-plugin/sync/schema.mjs";
import { exerciseVersion } from "../../dsh-plugin/sync/store.mjs";
import { CourseError, hashText, requireCourse, spaceById, validId, type CourseDirectory } from "./dsh-workspaces.ts";

type Sources = { listChats(): { id: string }[]; getChat(id: string): ChatRecord | null };
type Occurrence = {
	id: string;
	kind: RetestItem["kind"];
	reason: RetestReason;
	question: string;
	embeddedSolution?: string;
	pose: SessionEvidenceEvent;
	result: SessionEvidenceEvent;
	previousWork?: string;
	shared?: Attempt;
};

const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
const partKey = (position: { messageIndex: number; partIndex: number }) => position.messageIndex + ":" + position.partIndex;
function savedResult(record: ChatRecord, event: SessionEvidenceEvent) {
	const message = record.messages[event.messageIndex];
	return message?.role === "toolResult" ? message.details as Record<string, unknown> | undefined : undefined;
}

function reasonFor(event: SessionEvidenceEvent, kind: RetestItem["kind"], saved?: Record<string, unknown>): RetestReason | undefined {
	if (event.dismissed || event.outcome === "movedOn") return "skipped";
	if (event.kind === "outcome") {
		if (event.outcome === "surrendered" || event.outcome === "solvedWithHints") return event.outcome;
		if (event.outcome === "solved" && event.retest) return "retest";
		return;
	}
	if (event.dontKnow) return "dontKnow";
	if (event.correct === false || (kind === "explain" && saved?.correct === false)) return "incorrect";
	if (kind === "quiz" && saved?.weakEvidence === true) return "weakEvidence";
}

// Older booklets sometimes put the solution after the choices in the
// statement. Keep that section for comparison, never use it as a key.
// Code samples, empty answer lines and the saved lesson stay untouched.
function splitStatement(original: string) {
	if (!/(?:答案|解答|解析|answer|solution)/i.test(original)) return { question: original };
	const body = original.includes("\\n") ? recoverDocumentLayout(original) : original;
	const visible = readContentSpans(body).map(s => s.kind === "prose" ? s.raw : "\uFFFC".repeat(s.raw.length)).join("");
	const marker = /\r?\n[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*|__)?(?:参考答案|参考解答|正确答案|答案|解析|answer|solution)(?:\*\*|__)?[ \t]*[：:](?:\*\*|__)?/giu;
	for (const match of visible.matchAll(marker)) {
		const question = body.slice(0, match.index).trimEnd();
		const embeddedSolution = body.slice(match.index + match[0].length).trim();
		if (question && embeddedSolution && !/^[\s_＿()（）.。…-]+$/u.test(embeddedSolution)) return { question, embeddedSolution };
	}
	return { question: original };
}

/** Pair physical tool occurrences rather than node IDs or reusable call IDs.
 * The evidence projection already excludes failed calls, draft prompts and
 * the synthetic replay of an explicit skip. */
export function* closedQuestions(record: ChatRecord, includeCorrect = false,
	events = projectSessionEvidence(record)?.events ?? []): Generator<Omit<Occurrence, "reason"> & { reason?: RetestReason }> {
	if (typeof record.title !== "string" || !Array.isArray(record.messages)) return;
	const poses = new Map<string, { pose: SessionEvidenceEvent; previousWork?: string }>();
	for (const result of events) {
		if (result.kind === "question" || result.kind === "problem") {
			poses.set(partKey(result), { pose: result });
			continue;
		}
		if (!result.pose) continue;
		const key = partKey(result.pose);
		const source = poses.get(key);
		if (!source) continue;
		if (result.kind === "work") { source.previousWork = result.text; continue; }
		if (result.kind !== "outcome" && result.kind !== "answer") continue;
		poses.delete(key);
		const { pose, previousWork } = source;
		if (!pose.text || !pose.tool || pose.tool === "ask_user_question") continue;
		const type = toolQuestionKind(pose.tool);
		const kind = pose.kind === "problem" ? (pose.tool === PRACTICE_PROBLEM_TOOL ? "practice" : "plugin")
			: type === "ask" ? "plugin" : type;
		const saved = savedResult(record, result);
		const reason = reasonFor(result, kind, saved);
		if (!reason && !includeCorrect) continue;
		const id = hashText(JSON.stringify([record.id, record.createdAt, pose.messageId, pose.partIndex, pose.tool, pose.callId,
			pose.text, pose.context, pose.options, result.messageId, result.options, saved?.correctIndices]));
		yield { id, kind, reason, ...splitStatement(pose.text), pose, result, previousWork };
	}
}

function* occurrences(record: ChatRecord, questions: () => readonly Attempt[]): Generator<Occurrence> {
	for (const row of closedQuestions(record)) {
		if (row.reason) yield { ...row, reason: row.reason };
	}
	for (const q of questions()) {
		if (q.grade === "correct" || q.grade === "ungraded") continue;
		const reason = q.grade === "weak" ? "weakEvidence" : q.grade === "assisted" ? "solvedWithHints" :
			q.grade === "unknown" ? "dontKnow" : q.grade === "skipped" ? "skipped" : "incorrect";
		// There is no native tool call to replay or jump to. The stable key
		// identifies the question within the separate synced transcript.
		const position = { messageId: "sync-" + q.id, messageIndex: -1, partIndex: 0, atMs: q.time };
		yield { id: q.id, kind: q.options?.length ? "quiz" : "explain", reason, question: q.question, shared: q,
			pose: { ...position, kind: "question", context: q.context },
			result: { ...position, kind: "answer", text: q.answer } };
	}
}

function retestPreview(question: string, parsed = parsePracticeOptions(question)): string {
	const stem = parsed?.kind === "bank" ? parsed.prompt.replace(/\n[ \t]*(?:备选(?:词语?|项|答案)?|候选(?:词语?|项)?|词库|选项|word bank|options|choices)[：:]$/iu, "") : parsed?.prompt ?? question;
	return practicePreview(stem);
}

function statusOf(reason: RetestReason, last?: RetestAttempt) {
	return last?.outcome === "independent" ? "passed" :
		(last ? last.outcome === "skipped" : reason === "skipped") ? "skipped" : "pending";
}

function requireVersion(expected: unknown, actual: string | undefined) {
	requireCourse(expected === undefined || expected === actual, "复测题目已变化，请刷新后重试。", 409);
}

function item(record: ChatRecord, row: Occurrence, last?: RetestAttempt, parsed?: ReturnType<typeof parsePracticeOptions>,
	deferPreview = false): RetestItem {
	return {
		id: row.id, course: record.id, title: record.title, messageId: row.pose.messageId, time: row.result.atMs ?? row.pose.atMs,
		kind: row.kind, reason: row.reason, preview: deferPreview ? "" : retestPreview(row.question, parsed),
		status: statusOf(row.reason, last),
		...(row.shared && { questionVersion: exerciseVersion(row.shared) }),
		...(last && { last }),
	};
}

/** A saved quiz key is one-based in the shuffled display order. Never apply
 * it to the author's order. Without a snapshot (e.g. a skip) the original
 * validated option values can still provide an unambiguous answer key. */
function quizFields(input: unknown, saved: Record<string, unknown> | undefined, result: SessionEvidenceEvent) {
	const quiz = parseQuizInput(input);
	const authored = normalizeOptions(quiz?.options);
	const shown = result.options?.map(option => option.label);
	const options = shown ?? authored.map(option => option.label);
	const indices = saved?.correctIndices;
	let correct: number[] | undefined;
	const distinct = new Set(options).size === options.length;
	if (quiz && distinct && options.length === authored.length) {
		const key = resolveCorrect(quiz.correctAnswer, authored);
		const labels = authored.map(option => option.label);
		if (!key.error && key.indices.length && new Set(labels).size === labels.length && options.every(label => labels.includes(label))) {
			correct = key.indices.map(i => options.indexOf(labels[i - 1]!)).sort((a, b) => a - b);
		}
	}
	// A malformed key or two mutually inconsistent keys are not reliable
	// enough to auto-grade. Keep the question and the original explanation.
	if (shown && indices !== undefined) {
		const valid = distinct && Array.isArray(saved?.options) && saved.options.length === shown.length
			&& saved.options.every((o, i) => o?.index === i + 1)
			&& Array.isArray(indices) && indices.length && indices.every(i => Number.isInteger(i) && i > 0 && i <= shown.length)
			&& new Set(indices).size === indices.length;
		const snapshot = valid ? indices.map(i => i - 1).sort((a, b) => a - b) : undefined;
		correct = correct && snapshot && !isCorrect(snapshot, correct) ? undefined : snapshot;
	}
	return {
		...(options.length > 0 && { options, multiple: quiz?.multiSelect === true || (correct?.length ?? 0) > 1 }),
		...(correct && { correct }),
		solution: result.revealText ?? text(saved?.explanation) ?? text(quiz?.explanation),
	};
}

function questionInput(record: ChatRecord, pose: SessionEvidenceEvent) {
	const message = record.messages[pose.messageIndex];
	const block = message?.role === "assistant" ? message.content[pose.partIndex] : undefined;
	return block?.type === "toolCall" ? block.arguments : undefined;
}

/** The teaching phase (predict/check) and the learner's picks do not
 * describe selection mode. Legacy snapshots can prove multi-select with
 * a validated key, but a lone correct option cannot prove single-select. */
export function quizSelectionMode(record: ChatRecord, row: Pick<Occurrence, "pose" | "result" | "kind">): boolean | undefined {
	if (row.kind !== "quiz") return;
	const quiz = quizFields(questionInput(record, row.pose), savedResult(record, row.result), row.result);
	if (quiz.multiple) return true;
	return row.pose.options?.length ? false : undefined;
}

function questionFields(record: ChatRecord, row: Omit<Occurrence, "reason">): RetestQuestion {
	const { pose, result, question, kind } = row;
	if (row.shared) return { kind, question, context: pose.context, options: row.shared.options, multiple: row.shared.multiple };
	const input = questionInput(record, pose);
	const saved = savedResult(record, result);
	const quiz = row.kind === "quiz" ? quizFields(input, saved, result) : undefined;
	const solution = quiz?.solution ?? result.revealText ?? (row.kind === "explain" ? text(saved?.committed) ?? text(parseExplainInput(input)?.correctAnswer)
		: row.kind === "practice" ? text(input?.modelSolution) : undefined);
	// Figure attachments ride the raw pose arguments, filtered to snapshots
	// that still exist in the source record (a pruned snapshot drops out
	// instead of rendering a broken image in review).
	const attachments = (Array.isArray(input?.attachments) ? input.attachments : [])
		.filter((a: ProblemAttachment) => isSnapshotId(a?.snapshotId) && !!record.imageSnapshots?.[a.snapshotId])
		.map((a: ProblemAttachment) => ({ snapshotId: a.snapshotId, ...(typeof a.caption === "string" && a.caption.trim() ? { caption: a.caption.trim() } : {}) }));
	return {
		kind, question, context: pose.context, ...quiz,
		...(attachments.length ? { attachments } : {}),
		solution: [...new Set([row.embeddedSolution, solution].filter(Boolean))].join("\n\n") || undefined,
	};
}

function detail(record: ChatRecord, row: Occurrence, last?: RetestAttempt): RetestDetail {
	const { result, question, previousWork } = row;
	if (row.kind === "plugin") return { ...item(record, row, last), question };
	const previous = result.choices?.map(option => option.label).join("、") ?? result.text ?? result.otherText;
	return {
		...item(record, row, last), ...questionFields(record, row),
		previous: result.kind === "outcome" ? previousWork : previous, thinking: result.thinking,
		readingThinking: result.readingThinking,
		verdict: row.shared?.feedback ?? (result.kind === "outcome" ? result.text : undefined), missClass: result.missClass,
	};
}

// Only add labels supported by the question format. In particular, difficulty
// can be searched verbatim in the question, never inferred from prior answers.
function questionType(record: ChatRecord, row: Omit<Occurrence, "reason">, parsed: ReturnType<typeof parsePracticeOptions>) {
	if (row.shared) return row.shared.options?.length ? row.shared.multiple ? "多选题" : "单选题" : "简答题";
	if (row.kind === "quiz") {
		const multiple = quizSelectionMode(record, row);
		return multiple === undefined ? "" : multiple ? "多选题" : "单选题";
	}
	if (row.kind === "plugin") return "";
	// Booklet titles often include a separate label such as "第 5 题 · 中等·简答题".
	// A reference in a later paragraph or an answer choice is not a format.
	const heading = row.question.trimStart().split(/\r?\n/, 1)[0] ?? "";
	const label = heading.split(/[\s#*·•|（）()【】[\]、，,。.:：-]+/u)
		.find(word => /^(?:单选|多选|单项选择|多项选择|简答|填空|判断|计算|编程|论述|应用|综合|证明)题$/.test(word));
	if (label) return label.replace("单项选择题", "单选题").replace("多项选择题", "多选题");
	if (row.kind === "explain") return "简答题";
	const format = parsed?.kind;
	if (format === "bank" || isPracticeFillBlank(row.question)) return "填空题";
	return format === "multiple" ? "多选题" : format === "single" ? "单选题" : "";
}

// Date controls supply local calendar dates. End at the next local midnight,
// including on days whose duration differs from 24 hours.
function dateBoundary(value: unknown, end: boolean) {
	if (value === undefined || value === "") return undefined;
	requireCourse(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value), "复测日期无效。");
	const date = new Date(value + "T00:00:00");
	const [year, month, day] = value.split("-").map(Number);
	requireCourse(date.getFullYear() === year && date.getMonth() + 1 === month && date.getDate() === day, "复测日期无效。");
	return end ? date.setHours(24, 0, 0, 0) : date.getTime();
}

function retestScope(directory: CourseDirectory, space: unknown) {
	const index = directory.read();
	if (space != null) {
		requireCourse(typeof space === "string", "工作区编号无效。");
		spaceById(index, space);
	}
	// Replaying a source problem in a practice session must not add the
	// resulting mistakes back into the picker as fresh source questions.
	const allows = (id: unknown): id is string => validId(id) && !index.retiredRetests?.[id] && !index.courses[id]?.retestBatch
		&& (space == null || index.courses[id]?.spaceId === space);
	return {
		index, allows,
		courses: (chats: Sources) => new Set((space == null ? chats.listChats().map(chat => chat.id) : Object.keys(index.courses)).filter(allows)),
	};
}

function filteredRetests(directory: CourseDirectory, chats: Sources, input: Record<string, unknown>, includeFormat = false) {
	const scope = retestScope(directory, input.space);
	const { status = "pending", query = "" } = input;
	requireCourse(status === "pending" || status === "passed" || status === "skipped", "复测分类无效。");
	requireCourse(typeof query === "string" && query.length <= 500, "复测搜索内容过长。");
	const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
	const from = dateBoundary(input.from, false);
	const until = dateBoundary(input.to, true);
	requireCourse(from === undefined || until === undefined || from < until, "开始日期不能晚于结束日期。");
	const counts = { pending: 0, passed: 0, skipped: 0 };
	// The raw question is internal to the paginated path and is stripped
	// before returning a page. Suggestions never defer a preview.
	const rows: (RetestItem & { format?: string; deferredPreview?: string })[] = [];
	for (const course of scope.courses(chats)) {
		const record = chats.getChat(course);
		if (!record || record.id !== course || typeof record.title !== "string") continue;
		const title = record.title.toLowerCase();
		const remaining = terms.filter(term => !title.includes(term));
		const reader = retestReader(directory, course, scope.index);
		let attempts: ReturnType<typeof reader.read> | undefined;
		for (const row of occurrences(record, reader.questions)) {
			const time = row.result.atMs ?? row.pose.atMs;
			if (from !== undefined && (time == null || time < from)) continue;
			if (until !== undefined && (time == null || time >= until)) continue;
			const question = remaining.length ? row.question.toLowerCase() : "";
			const missingTerms = remaining.filter(term => !question.includes(term));
			if (missingTerms.some(term => !/^(?:单选|多选|简答|填空)题?$/.test(term))) continue;
			const deferPreview = !includeFormat && !missingTerms.length;
			const parsed = deferPreview ? null : parsePracticeOptions(row.question);
			let format = missingTerms.length ? questionType(record, row, parsed) : "";
			if (!missingTerms.every(term => format.includes(term))) continue;
			attempts ??= reader.read();
			const last = attempts[row.id];
			const category = statusOf(row.reason, last);
			counts[category]++;
			if (category !== status) continue;
			const value = item(record, row, last && { time: last.time, outcome: last.outcome }, parsed, deferPreview);
			if (includeFormat) format ||= questionType(record, row, parsed);
			rows.push(deferPreview ? { ...value, deferredPreview: row.question }
				: includeFormat && format ? { ...value, format } : value);
		}
	}
	rows.sort((a, b) => Number(a.reason === "weakEvidence") - Number(b.reason === "weakEvidence")
		|| (b.last?.time ?? b.time ?? 0) - (a.last?.time ?? a.time ?? 0) || a.id.localeCompare(b.id));
	return { rows, counts };
}

function page(directory: CourseDirectory, chats: Sources, input: Record<string, unknown>): RetestPage {
	const { offset = 0, limit = 30 } = input;
	requireCourse(typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0
		&& typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 && limit <= 100, "复测页码无效。");
	const { rows, counts } = filteredRetests(directory, chats, input);
	const selectable = rows.filter(row => row.kind !== "plugin").map(retestRef);
	const items = rows.slice(offset, offset + limit).map(({ deferredPreview, ...row }) =>
		deferredPreview === undefined ? row : { ...row, preview: retestPreview(deferredPreview) });
	return { items, selectable, counts, offset, total: rows.length };
}

/** Regenerate the entire filtered selection from local records. Never trust
 * client-supplied previews, references, or pagination as the AI's source. */
export function retestCandidates(directory: CourseDirectory, chats: Sources, input: Record<string, unknown>): RetestCandidate[] {
	const { rows } = filteredRetests(directory, chats, input, true);
	return rows.filter(row => row.kind !== "plugin").map(row =>
		({ ...retestRef(row), kind: row.kind, preview: row.preview, time: row.time, ...(row.format && { format: row.format }) }));
}

const missing = "原题已删除或不在当前工作区。";

/** Resolve only selected references from live sources, once per course. The
 * request's order is the practice order, even when courses are interleaved. */
export function getRetestBatch(directory: CourseDirectory, chats: Sources, refs: readonly RetestRef[], space?: string): RetestDetail[] {
	const scope = retestScope(directory, space);
	requireCourse(Array.isArray(refs) && refs.length, "请先选择要练习的原题。");
	const grouped = new Map<string, Map<string, number>>();
	for (const [position, ref] of refs.entries()) {
		requireCourse(validRetestId(ref?.id) && scope.allows(ref.course), missing, 404);
		const positions = grouped.get(ref.course) ?? new Map<string, number>();
		requireCourse(!positions.has(ref.id), "请勿重复选择同一道原题。");
		positions.set(ref.id, position);
		grouped.set(ref.course, positions);
	}
	const resolved: RetestDetail[] = [];
	for (const [course, positions] of grouped) {
		const record = chats.getChat(course);
		requireCourse(record && record.id === course, missing, 404);
		const reader = retestReader(directory, course, scope.index);
		const attempts = reader.read();
		for (const row of occurrences(record, reader.questions)) {
			const position = positions.get(row.id);
			if (position === undefined) continue;
			requireCourse(row.kind !== "plugin", "插件题仅支持预览，无法加入练习。");
			const value = detail(record, row, attempts[row.id]);
			requireVersion(refs[position]!.questionVersion, value.questionVersion);
			resolved[position] = value;
			positions.delete(row.id);
			if (!positions.size) break;
		}
		requireCourse(!positions.size, missing, 404);
	}
	return resolved;
}

/** Resolve a checked selection in one pass, under the same workspace and
 * duplicate guards as a practice. Never export the original chat or student. */
export function exportRetestQuestions(directory: CourseDirectory, chats: Sources, input: Record<string, unknown>): RetestQuestion[] {
	const { items, space } = input;
	requireCourse(Array.isArray(items) && items.length <= 200, "每个手机题单最多 200 题，请分批导出。");
	requireCourse(space === undefined || typeof space === "string", "工作区编号无效。");
	return getRetestBatch(directory, chats, items, space)
		.map(({ kind, question, context, options, multiple, correct, solution }) =>
			({ kind, question, context, options, multiple, correct, solution }));
}

/** Course export includes correct answers to completed checks, but never
 * creates a retest record. Re-check membership and the physical questions on
 * both requests. A global course (space: null) is a scope of its own here. */
export function coursePhoneRequest(directory: CourseDirectory, chats: Sources, input: Record<string, unknown>) {
	const { action, space, course, ids, references } = input;
	const index = directory.read();
	requireCourse(space === null || typeof space === "string", "工作区编号无效。");
	if (space !== null) spaceById(index, space);
	requireCourse(validId(course) && (index.courses[course]?.spaceId ?? null) === space, missing, 404);
	const record = chats.getChat(course);
	requireCourse(record?.id === course, missing, 404);
	if (action === "course-phone-list") {
		const rows = [];
		for (const row of closedQuestions(record, true)) {
			if (row.kind === "plugin") continue;
			const parsed = parsePracticeOptions(row.question);
			rows.push({ id: row.id, preview: practicePreview(parsed?.prompt ?? row.question), format: questionType(record, row, parsed) });
		}
		return rows;
	}
	requireCourse(action === "course-phone-export" && Array.isArray(ids) && ids.length > 0 &&
		ids.every(validRetestId) && typeof references === "boolean", "请重新选择要导出的题目。");
	requireCourse(ids.length <= 200, "每个手机题单最多 200 题，请分批导出。");
	const selected = new Set(ids);
	requireCourse(ids.length === selected.size, "请重新选择要导出的题目。");
	const questions: RetestQuestion[] = [];
	for (const row of closedQuestions(record, true)) {
		if (row.kind === "plugin" || !selected.delete(row.id)) continue;
		const original = questionFields(record, row);
		if (!references) {
			delete original.correct;
			delete original.solution;
		}
		questions.push(original);
	}
	requireCourse(!selected.size, "题目数量有变化，请重新选择。", 409);
	return questions;
}

export function retestRequest(directory: CourseDirectory, chats: Sources, input: Record<string, unknown>): RetestPage | RetestDetail | RetestItem {
	const { action, space, course, id } = input;
	if (action === "retest-list") return page(directory, chats, input);
	const scope = retestScope(directory, space);
	requireCourse(action === "retest-record" || action === "retest-detail", "复测操作无效。");
	requireCourse(scope.allows(course) && validRetestId(id), missing, 404);
	const record = chats.getChat(course);
	requireCourse(record && record.id === course, missing, 404);
	const reader = retestReader(directory, course, scope.index);
	for (const row of occurrences(record, reader.questions)) {
		if (row.id !== id) continue;
		if (action === "retest-detail") {
			const { last, retained } = reader.history(id);
			const value = detail(record, row, last);
			requireVersion(input.questionVersion, value.questionVersion);
			return { ...value, ...(retained.length && { retained }) };
		}
		const questionVersion = row.shared && exerciseVersion(row.shared);
		requireVersion(input.questionVersion, questionVersion);
		const saved = item(record, row, saveRetest(directory, course, id, input, questionVersion));
		const pending = pendingRetestCount(directory, course);
		if (pending !== undefined) saved.pendingRetests = pending;
		return saved;
	}
	throw new CourseError(missing, 404);
}
