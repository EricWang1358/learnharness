import type { Attempt, Row, Submission } from "../../dsh-plugin/sync/schema.mjs";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { derivePlanStatusesLh, derivedNodeStatus } from "../core/contracts/plan.ts";
import type { CreatorTurn, RetestAttempt } from "../core/dsh-workspace.ts";
import { projectSessionEvidence, type SessionEvidenceEvent } from "../core/session-evidence.ts";
import { closedQuestions, quizSelectionMode } from "./dsh-retest.ts";
import { desktopSource } from "./dsh-sync-book.ts";
import { desktopReceipts } from "./dsh-answer-drafts.ts";
import { hashText } from "./dsh-workspaces.ts";

const stamp = (value: number | null) => value && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const joined = (...items: (string | undefined)[]) => items.filter(Boolean).join("\n");
const position = (e: { messageIndex: number; partIndex: number }) => e.messageIndex + "/" + e.partIndex;

// A projection may outlive its native conversation. Revalidate the displayed
// text and derive the assistant anchor only when the reader expands a hit.
export function desktopSearchTarget(record: ChatRecord, row: Row) {
	const snap = desktopProjection(record, "");
	if (!snap?.rows.some(r => r.id === row.id && r.text === row.text)) return;
	const projected = projectSessionEvidence(record);
	const event = projected?.events.find(e =>
		hashText(snap.source + "/" + position(e) + (row.tag === "feedback" ? "/grade" : "")) === row.id);
	const messageId = event ? event.pose?.messageId ??
		record.messages.slice(event.messageIndex).find(m => m.role === "assistant")?.id :
		projected?.sideMessages.find(m => hashText(snap.source + "/side/" + m.threadId + "/" + m.messageId) === row.id)?.anchorMessageId;
	return { course: record.id, messageId };
}

function answer(e: SessionEvidenceEvent) {
	if (e.dismissed) return "跳过这道题";
	// These two fields are the learner's submitted notes on the answer card.
	// No assistant thinking, provider payload, scratchpad or draft is read.
	return joined(e.dontKnow ? "我还不会" : e.choices?.map(c => c.label).join("、") || e.text, e.otherText,
		e.thinking && "思路：" + e.thinking, e.readingThinking && "阅读思路：" + e.readingThinking);
}

function grade(e: SessionEvidenceEvent, weak: boolean): Attempt["grade"] {
	if (e.dismissed || e.outcome === "movedOn") return "skipped";
	if (e.dontKnow || e.outcome === "surrendered") return "unknown";
	if (e.outcome === "solvedWithHints") return "assisted";
	if (weak) return "weak";
	if (e.correct === false) return "incorrect";
	if (e.correct || e.outcome === "solved") return "correct";
	return "ungraded";
}

const verdicts = { correct: "正确", incorrect: "需复习", weak: "待巩固", unknown: "未解决",
	assisted: "提示后完成", skipped: "已跳过", ungraded: "" };

/** Whitelist the same evidence the transcript and retest picker already use.
 * There is deliberately no generic serialization of a native message. */
export function desktopProjection(record: ChatRecord, directory: string,
	reviews: Record<string, RetestAttempt> = {}, interludes: CreatorTurn[] = []): Submission | undefined {
	const projected = projectSessionEvidence(record);
	if (!projected) return;
	const source = desktopSource(record.id);
	const started = stamp(Date.parse(record.createdAt));
	const updated = stamp(Date.parse(record.updatedAt)) || started;
	const title = record.title.trim().slice(0, 512) || "未命名课程";
	const snap: Submission = { source, directory, title, channel: "desktop", kind: record.kind ?? "teach",
		updated, revision: updated, rows: [], attempts: [], mastery: [],
		reviews: Object.entries(reviews).map(([id, review]) => ({ id, review })) };
	const add = (key: string, at: number | null, who: Row["who"], text?: string, tag?: Row["tag"]) => {
		if (!text?.trim()) return;
		const time = stamp(at) || started;
		snap.updated = Math.max(snap.updated, time);
		snap.rows.push({ id: hashText(source + "/" + key), time, who, text, tag });
	};
	const tree = record.tree;
	let progressTime = 0;
	if (tree?.nodes.length) {
		const status = derivePlanStatusesLh(tree, record.messages);
		snap.plan = {
			nodes: tree.nodes.map(({ id, title, summary }) => ({ id, title, summary, status: derivedNodeStatus(status, id) })),
			edges: tree.edges.map(({ from, to }) => ({ from, to })),
		};
		// Successful rewrites date the map. Only a change in the current
		// node moves its position, not every follow-up on that same node.
		let authored = 0, current: string | undefined;
		for (const message of record.messages) {
			if (message.role === "toolResult" && message.toolName === "plan_init" && !message.isError &&
				(message.details as { ok?: unknown } | undefined)?.ok === true) {
				authored = Math.max(authored, stamp(message.timestamp));
			}
		}
		const ids = new Set(tree.nodes.map(node => node.id));
		for (const event of projected.events) {
			if (event.kind !== "question" || !event.nodeId || !ids.has(event.nodeId) || current === event.nodeId) continue;
			current = event.nodeId;
			progressTime = Math.max(progressTime, stamp(event.atMs));
		}
		if (authored || progressTime) snap.planTime = Math.max(authored, progressTime);
	}
	const order = new Map<string, string[]>();
	const feedback = new Map<string, string>();
	const confirm = desktopReceipts(snap);
	for (const item of closedQuestions(record, true, projected.events)) {
		const { id, pose, result, reason, question, previousWork } = item;
		const options = (result.options ?? pose.options)?.map(o => o.label);
		if (options?.length) order.set(position(pose), options);
		const time = stamp(result.atMs) || stamp(pose.atMs) || started;
		const raw = record.messages[result.messageIndex];
		const correct = raw?.role === "toolResult" ? (raw.details as { correct?: unknown } | undefined)?.correct : undefined;
		const outcome = grade({ ...result, correct: result.correct ?? (typeof correct === "boolean" ? correct : undefined) },
			reason === "weakEvidence");
		const topic = tree?.nodes.find(n => n.id === pose.nodeId)?.title || title;
		const response = result.kind === "outcome" ? previousWork : answer(result);
		const explanation = joined(result.kind === "outcome" ? result.text : undefined, result.dismissed ? undefined : result.revealText);
		const confidence = result.confidence;
		const a: Attempt = { id, time, question, topic, context: pose.context, grade: outcome,
			answer: response, options, multiple: quizSelectionMode(record, item), confidence, feedback: explanation };
		if (result.kind === "answer" && pose.kind === "question") confirm(pose, a.multiple === true);
		snap.attempts.push(a);
		if (outcome !== "skipped") progressTime = Math.max(progressTime, time);
		feedback.set(position(result), joined(verdicts[outcome], explanation));
		if (outcome !== "skipped" && outcome !== "ungraded") snap.mastery.push({ name: topic, time, confidence,
			correct: outcome === "unknown" ? null : outcome !== "incorrect", ...(outcome === "unknown" && { dontKnow: true }),
			weak: outcome === "weak" || outcome === "assisted", detail: question });
	}
	for (const e of projected.events) {
		const key = position(e);
		switch (e.kind) {
			case "learner_text": case "work":
				add(key, e.atMs, "user", e.text, e.kind === "work" ? "answer" : undefined);
				break;
			case "tutor_text":
				add(key, e.atMs, "teacher", e.text);
				break;
			case "question": case "problem": {
				const options = order.get(key) ?? e.options?.map(o => o.label);
				add(key, e.atMs, "teacher", joined(e.context, e.text,
					options?.map((o, i) => String.fromCharCode(65 + i) + ". " + o).join("\n")), "question");
				break;
			}
			case "answer":
				add(key, e.atMs, "user", joined(answer(e), e.confidence != null ? "把握度：" + e.confidence + "%" : undefined), "answer");
				add(key + "/grade", e.atMs, "teacher", feedback.get(key), "feedback");
				break;
			case "outcome":
				add(key + "/grade", e.atMs, "teacher", feedback.get(key) || e.text, "feedback");
		}
	}
	for (const row of projected.sideMessages) {
		add("side/" + row.threadId + "/" + row.messageId, row.atMs, row.role === "user" ? "user" : "teacher", row.text, "side");
	}
	for (const turn of interludes) {
		if (turn.status === "running") continue;
		add("ask/" + turn.id, turn.time, "user", turn.request, "side");
		add("reply/" + turn.id, turn.time, "teacher",
			turn.parts.map(p => p.type === "text" ? p.text : "").join(""), "side");
	}
	snap.rows.sort((a, b) => a.time - b.time);
	const current = snap.plan?.nodes.find(n => n.status === "current");
	const visited = snap.plan?.nodes.filter(n => n.status === "visited").length;
	const answered = snap.attempts.filter(q => q.grade !== "skipped").length;
	snap.progress = [current && "当前学习「" + current.title + "」",
		visited && "已学 " + visited + " 个计划节点", answered && "已作答 " + answered + " 题"].filter(Boolean).join(" · ") || undefined;
	if (snap.progress && progressTime) snap.progressTime = progressTime;
	return snap;
}
