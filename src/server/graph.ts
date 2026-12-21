import * as fs from "node:fs";
import { LEDGER_FILES, POSITIONS_FILE } from "../../config.ts";
import type { GraphSnapshot } from "../core/contracts.ts";
import type { GraphCostSummary } from "../core/cost-summary.ts";
import { graphCostSummary } from "../core/cost-summary.ts";
import { graphSnapshot } from "../core/graph.ts";
import { birthSessionPartition } from "../core/session-clusters.ts";
import {
	deleteNodeTraces,
	type NodeDeletionStats,
} from "../core/graph-deletion.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { stores } from "./stores.ts";
import { classroomTopics, collectEvidence } from "./dsh-evidence.ts";
import { callCost } from "./pricing.ts";
import { courses, requireCourse } from "./dsh-workspaces.ts";
import { studyLinks } from "./study-link-store.ts";
import type { StudyGraph } from "./dsh-graph-links.ts";
import type { LinkScope } from "../core/knowledge-links.ts";

/**
 * Server-side graph entry for the home view (GET /api/graph). A PURE READ:
 * the extraction pipeline (the sole graph writer) is triggered by quiz
 * answers in sessions (turn-service), never from here — the home view
 * reflects whatever the pipeline has merged so far.
 */
export function graphView(courseIds?: ReadonlySet<string>): GraphSnapshot {
	const organization = stores.sourceOrganizationStore.read();
	const names = Object.fromEntries(Object.entries(organization.placements).flatMap(([id, p]) => p.name === undefined ? [] : [[id, p.name]]));
	if (courseIds) {
		const local = (p: { chatId: string }) => courseIds.has(p.chatId);
		const nodes = stores.graphStore.readNodes().filter(n => n.provenance.some(local))
			.map(n => ({ ...n, provenance: n.provenance.filter(local) }));
		const ids = new Set(nodes.map(n => n.id));
		const chains = stores.graphStore.readChains()
			.filter(c => c.provenance.some(local) && ids.has(c.conclusion) && c.premises.every(id => ids.has(id)))
			.map(c => ({ ...c, provenance: c.provenance.filter(local) }));
		return graphSnapshot({ ...stores, graphStore: { ...stores.graphStore,
			readNodes: () => nodes, readChains: () => chains, readSources: () => [],
			readPositions: () => Object.fromEntries(Object.entries(stores.graphStore.readPositions() ?? {}).filter(([id]) => ids.has(id))),
		} }, names);
	}
	return graphSnapshot(stores, names);
}

/** Project existing plans at read time, including courses created before
 * graph support. The extraction ledgers, chain truth and grades stay intact. */
export function classroomGraph(courseIds?: ReadonlySet<string>): GraphSnapshot {
	const view = graphView(courseIds);
	const records = stores.chatStore.listChats(undefined, courseIds).flatMap(({ id }) => {
		if (courseIds && !courseIds.has(id)) return [];
		const record = stores.chatStore.getChat(id);
		return record ? [record] : [];
	});
	const topics = classroomTopics(records, view.propositions);
	const byCourse = Map.groupBy(topics, n => n.provenance[0]!.chatId);
	const selectable = new Set([...view.propositions, ...topics].map(n => n.id));
	const started = new Map<string, NonNullable<GraphSnapshot["startedFrom"]>[string]>();
	for (const record of records) {
		const seed = record.messages[0];
		if (seed?.role === "custom" && seed.customType === "graph-context" && record.messages.some(m => m.role === "user")) {
			const picks = (seed.details as { propositions?: { id: string }[] } | undefined)?.propositions;
			if (Array.isArray(picks)) for (const id of new Set(picks.map(p => p?.id))) {
				if (!selectable.has(id)) continue;
				const sessions = started.get(id) ?? [];
				sessions.push({ id: record.id, title: record.title, practice: record.kind === "practice" });
				started.set(id, sessions);
			}
		}
		const nodes = byCourse.get(record.id);
		if (!nodes?.length) continue;
		const { id, tree } = record;
		const prefix = "plan:" + id + ":";
		view.sessions[id] = record.title || id;
		const members = new Set(nodes.map(n => n.id));
		for (const n of nodes) view.nodeSessions[n.id] = [id];
		for (const edge of tree?.edges ?? []) {
			const from = prefix + edge.from, to = prefix + edge.to;
			if (from !== to && members.has(from) && members.has(to)) view.edges.push({ from, to });
		}
		const cluster = view.clusters.find(c => c.id === id);
		if (cluster) cluster.members = [...cluster.members, ...members].sort();
		else if (members.size >= 3) view.clusters.push({ id, label: view.sessions[id]!, members: [...members].sort() });
	}
	if (started.size) view.startedFrom = Object.fromEntries(started);
	if (topics.length) {
		view.nodes.push(...topics);
		const evidence = collectEvidence([...view.propositions, ...topics], records);
		const ids = new Set(topics.map(n => n.id));
		view.courseTopics = Object.fromEntries(evidence.filter(e => ids.has(e.id)).map(e => [e.id, e.attempts]));
	}
	studyLinks.overlay(view);
	return view;
}

/** The plugin backend must resolve the very same selectable ids as the picker.
 * Keep plan nodes out of the extraction ledgers and the normal canvas propositions. */
export function pickerGraph(courseIds?: ReadonlySet<string>): GraphSnapshot {
	const view = classroomGraph(courseIds);
	const { courseTopics } = view;
	if (courseTopics) view.propositions.push(...view.nodes.filter(n => Object.hasOwn(courseTopics, n.id)));
	return view;
}

/** Never use whichever workspace is active in another window. Bind a local
 * link request to its originating course; missing metadata fails closed. */
export function studyGraphFor(chatId: string, scope: LinkScope): StudyGraph {
	const index = courses.read();
	const course = index.courses[chatId];
	requireCourse(course, "课程不存在。", 404);
	if (scope === "global") return { scope, view: pickerGraph() };
	const { spaceId } = course;
	requireCourse(spaceId && index.spaces.some(s => s.id === spaceId), "本课没有关联工作区，请先选择工作区。", 409);
	const ids = new Set(Object.entries(index.courses).filter(([, c]) => c.spaceId === spaceId).map(([id]) => id));
	return { scope, spaceId, view: pickerGraph(ids) };
}

export function practicePicker(courseIds?: ReadonlySet<string>) {
	const { propositions, chains, sessions, fileSources, startedFrom } = pickerGraph(courseIds);
	return { propositions, chains, sessions, fileSources, ...(startedFrom && { startedFrom }) };
}

/** The graph view's cost surface (GET /api/graph/costs — the 2026-09 cost
 *  pill): fold every usage channel into stage totals + recent runs. A pure
 *  read over the chat records (chat-front-door runs), the notes sources
 *  (notes-front-door runs), and the naming ledger (graph-global runs);
 *  dollars are inferred by the pure core fold (core/cost-summary.ts +
 *  prices.ts) — nothing here stores or caches money. */
export function graphCosts(): GraphCostSummary {
	const chats = stores.chatStore
		.listChats()
		.flatMap((summary) => {
			const record = stores.chatStore.getChat(summary.id);
			return record?.extractions?.length
				? [{ title: record.title ?? summary.id, extractions: record.extractions }]
				: [];
		});
	const sources = stores.graphStore
		.readSources()
		.filter((s) => s.extractions?.length)
		.map((s) => ({ filePath: s.filePath, extractions: s.extractions! }));
	return graphCostSummary({ chats, sources }, callCost);
}

/** The graph's version stamp (session-deletion wave 6): the max mtime
 * across every graph data file — ledgers, positions. Moves on ANY
 * graph write (merge append, settle, or a deletion's atomic rewrite),
 * never moves on reads, and needs no bookkeeping of its own: the fs
 * IS the counter. Consumers poll it (the activity feed
 *  carries it; the DELETE response returns it) to know clusters/layout
 *  must refetch — the "graph changed underneath me" signal. */
export function graphRevision(): number {
	let revision = 0;
	for (const file of [
		studyLinks.location,
		LEDGER_FILES.nodes,
		LEDGER_FILES.chains,
		LEDGER_FILES.sessions,
		LEDGER_FILES.coverage,
		POSITIONS_FILE,
	]) {
		try {
			revision = Math.max(revision, fs.statSync(file).mtimeMs);
		} catch {
			/* absent — nothing has ever written it */
		}
	}
	return revision;
}

// ─── single-node deletion (node interlude, owner-locked full-death) ──────────

/** What deleteGraphNode did — the route maps it straight to HTTP. */
export type NodeDeleteOutcome =
	| { ok: false; status: 404; code: "not_found"; error: string }
	| { ok: false; status: 409; code: "extraction_running"; error: string }
	| { ok: true; stats: NodeDeletionStats; graphRevision: number };

/**
 * Delete one node by id — FULL DEATH (core/graph-deletion.ts for the
 * ledger semantics). The guard family is deliberately NOT the chat
 * one, and the reasoning is worth writing down:
 *
 *   - No turn/jobs gates. Turns and background jobs never write the
 *     graph ledgers; a turn's follow-up extraction registers as a run,
 *     and every code path here is synchronous — nothing can register
 *     or merge between the gate and the ledger rewrite (the event loop
 *     never yields inside this function).
 *   - THE EXTRACTION GATE — 409 while ANY pipeline run is registered,
 *     anywhere. A mid-flight run holds findings extracted from
 *     transcripts that predate the deletion; its merges could re-add
 *     aliases, provenance, or events to the dying node (the
 *     re-reference risk the dispatch flags). Unlike chat deletion we
 *     do NOT abort the run: it belongs to some session, and killing
 *     that session's spend is outside this deletion's blast radius —
 *     the UI retries once the dock drains. A run that starts AFTER
 *     the deletion is legitimate re-learning: it reads post-deletion
 *     ledgers, mints a fresh node for a re-taught topic, and
 *     mergeFindings ignores linkTo ids that no longer exist (the
 *     existingIds guard) — no dangling edges, no resurrection.
 */
export function deleteGraphNode(nodeId: string): NodeDeleteOutcome {
	if (extractionStatuses().length > 0) {
		return {
			ok: false,
			status: 409,
			code: "extraction_running",
			error: "An extraction is running — try again when it finishes",
		};
	}
	// THE SYNC BLOCK — no awaits below (the doc above): the gate and the
	// rewrite are one atomic stretch of the event loop.
	const stats = deleteNodeTraces(stores.graphStore, nodeId);
	if (stats === null) {
		return { ok: false, status: 404, code: "not_found", error: "No such node" };
	}
	return { ok: true, stats, graphRevision: graphRevision() };
}

