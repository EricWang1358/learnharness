import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { serverExecute } from "../agent/tool-execute.ts";
import type { GraphEdge, GraphSnapshot } from "../core/contracts/graph.ts";
import {
	KNOWLEDGE_LINK_TOOL, LINK_BATCH_LIMIT, LINK_REASON_LIMIT,
	type KnowledgeLinkProposal, type LinkScope, type StudyLink,
} from "../core/knowledge-links.ts";

export const STUDY_LINK_PROMPT =
	"Only for an explicit request to connect knowledge graph topics (串联知识点、用虚线连接子图), " +
	"use propose_knowledge_links once for the batch. If you need titles or groups, call query_knowledge_graph first. " +
	"Scope is fixed by the learner's current message: this workspace unless they explicitly request the global graph. " +
	"Use only titles and topology, never files, commands or grades. Bridge different groups only when the connection has a specific study benefit. " +
	"Leave uncertain pairs out. A proposal is a preview, only the learner can save or undo it in chat.";

/** Scope follows this learner turn only. Neither titles, tool arguments,
 * prior global requests nor a model-authored message can widen it. */
export function studyLinkScope(text: string): LinkScope | undefined {
	const request = text.normalize("NFKC").toLowerCase();
	const graph = /知识点|考点|知识图|图谱|子图|节点|结点|连通分量|知识网络|这张图|这些点|\b(?:knowledge (?:graph|map)|subgraphs?|components?|nodes?|topics?)\b/.test(request);
	const link = /串[联连]|联系起来|关联起来|连(?:接|线|起来|一下|一连|起)|连通(?!分量)|串一下|串起|(?:画|加|补|建|生成|建议|推荐|新增)[^,。!?\n]{0,10}虚线|打通|桥接|\b(?:connect|bridge|link|reconnect)\b|(?:add|draw|propose|suggest) (?:some )?dashed links?/.test(request);
	if (!graph || !link) return;
	// Asking about the meaning or status of existing links is not consent
	// to propose changes. Keep requests like “能帮我串联知识点吗” actionable.
	if (/(?:别|不要|不想|无需|不用|禁止|不需要)[^,。!?\n]{0,24}(?:串[联连起]|连(?:接|线|起来|一连)|画虚线|加虚线)|\b(?:do not|don't|never) (?:\w+ ){0,3}(?:connect|link|bridge|draw|add)\b/.test(request)) return;
	if (/(?:什么是|解释一下|讲讲|为什么|如何|怎么)[^,。!?\n]{0,24}(?:串联|连接|连线|串起来|画虚线)|(?:串联|连接|连线)(?:了|过)?(?:哪些|什么|了吗|没有|了没)|\b(?:how (?:do|can) i|what does|explain how to)\b/.test(request)) return;
	// “全局锁” or “global attention” can be the topic being studied.
	// Widen only when the qualifier names the graph or the requested scope.
	const global = /全局的?(?:知识|图谱|考点|子图|节点|结点|连通分量|课程|范围|里|中|串联|连接|$|[,。!?\s])|跨(?:所有)?工作(?:区|空间)|所有工作区|\b(?:global (?:knowledge |study )?(?:graph|map|topics?|nodes?|subgraphs?)|all workspaces|across workspaces)\b/.test(request);
	const local = /(?:不(?!同)|别|无需|排除|除去|避免)[^,。!?\n]{0,16}(?:全局|跨工作|所有工作区)|(?:只|仅)(?:限|看|用|在|处理)?(?:当前|本)工作区|(?:not|no|without) (?:the )?(?:global|all workspaces)|(?:this|current) workspace only/.test(request);
	return global && !local ? "global" : "workspace";
}

export type LinkView = Pick<GraphSnapshot, "propositions" | "edges" | "logicalEdges" | "studyLinks">;
export type StudyGraph = { view: LinkView; scope: "workspace"; spaceId: string } | { view: LinkView; scope: "global" };
const fold = (s: string) => s.normalize("NFKC").trim().toLowerCase();

/** Undirected components are only for finding gaps. Preserve direction on
 * actual arrows and collapse multi-premise junctions by their logical edges. */
function topology(view: LinkView) {
	const titles = new Map(view.propositions.map(n => [n.id, n.name]));
	const names = new Map<string, string | undefined>();
	const parent = new Map<string, string>();
	for (const [id, title] of titles) {
		const key = fold(title);
		names.set(key, names.has(key) ? undefined : id);
		parent.set(id, id);
	}
	function find(id: string): string {
		while (id !== parent.get(id)) {
			parent.set(id, parent.get(parent.get(id)!)!);
			id = parent.get(id)!;
		}
		return id;
	}
	function join(from: string, to: string) {
		if (!parent.has(from) || !parent.has(to)) return false;
		const a = find(from), b = find(to);
		if (a === b) return false;
		parent.set(b, a);
		return true;
	}
	const solid = new Map<string, GraphEdge>();
	for (const edge of [...view.logicalEdges, ...view.edges]) {
		if (!titles.has(edge.from) || !titles.has(edge.to)) continue;
		solid.set(JSON.stringify([edge.from, edge.to]), edge);
		join(edge.from, edge.to);
	}
	for (const { from, to } of view.studyLinks ?? []) join(from, to);
	return { find, join, solid, titles, resolve: (key: string) => titles.has(key) ? key : names.get(fold(key)) };
}

export function titleTopology({ view, scope }: StudyGraph, query = "", offset = 0) {
	const { find, solid, titles } = topology(view);
	const needle = fold(query);
	const matching = [...titles.keys()].filter(id => !needle || fold(titles.get(id)!).includes(needle) || fold(id) === needle);
	const ids = new Set(matching.slice(offset, offset + 128));
	const groups = new Map<string, number>();
	for (const id of titles.keys()) if (!groups.has(find(id))) groups.set(find(id), groups.size + 1);
	const rows = (edges: Iterable<GraphEdge>) => [...edges].filter(e => ids.has(e.from) || ids.has(e.to)).map(e => [e.from, e.to]);
	return {
		scope, totalNodes: titles.size, totalGroups: groups.size, matching: matching.length,
		columns: ["id", "title", "group"], nodes: [...ids].map(id => [id, titles.get(id), groups.get(find(id))]),
		arrows: rows(solid.values()), dashed: rows(view.studyLinks ?? []),
		nextOffset: offset + ids.size < matching.length ? offset + ids.size : null,
	};
}

type Pair = GraphEdge & { reason: string };
export function linkCandidates(view: LinkView, pairs: Pair[]): StudyLink[] {
	const { titles, resolve, join } = topology(view);
	const links: StudyLink[] = [];
	for (const pair of pairs) {
		const from = resolve(pair.from.trim()), to = resolve(pair.to.trim()), reason = pair.reason.trim();
		if (!from || !to || !reason || reason.length > LINK_REASON_LIMIT || !join(from, to)) continue;
		links.push({ from, to, fromTitle: titles.get(from)!, toTitle: titles.get(to)!, reason });
	}
	return links;
}

const parameters = Type.Object({
	links: Type.Array(Type.Object({
		from: Type.String({ minLength: 1, maxLength: 512 }), to: Type.String({ minLength: 1, maxLength: 512 }),
		reason: Type.String({ minLength: 1, maxLength: LINK_REASON_LIMIT, description: "A specific, short study connection in the learner's language." }),
	}, { additionalProperties: false }), { minItems: 1, maxItems: LINK_BATCH_LIMIT }),
}, { additionalProperties: false });

export function dshLinkTool(read: () => StudyGraph | undefined): AgentTool<any> {
	return {
		name: KNOWLEDGE_LINK_TOOL, label: "预览知识点串联",
		description: "Preview one batch of optional dashed study links between disconnected groups. Use existing IDs from query_knowledge_graph or unambiguous exact titles. No file access or writes. The learner saves in chat.",
		parameters,
		execute: serverExecute(KNOWLEDGE_LINK_TOOL, parameters, ({ links: proposed }) => {
			try {
				const graph = read();
				if (!graph) return "Unavailable. Requires an explicit graph linking request in this creator turn with graph tools enabled.";
				const links = linkCandidates(graph.view, proposed);
				if (!links.length) return "No preview. Unknown, ambiguous or already connected topics. Check the current graph before suggesting other links.";
				const details: KnowledgeLinkProposal = {
					kind: "knowledge-link-preview", id: randomUUID(), scope: graph.scope,
					...(graph.scope === "workspace" && { spaceId: graph.spaceId }), links,
				};
				// The card needs an immutable receipt. The model already has the
				// arguments, so return just accepted pairs and the confirmation state.
				return { text: JSON.stringify({ status: "preview_only", scope: graph.scope,
					pairs: links.map(l => [l.from, l.to]), omitted: proposed.length - links.length,
					next: "Tell the learner to review the preview and click Save. Nothing has been saved." }), details };
			} catch {
				return "The graph could not be checked. No preview was created.";
			}
		}),
	};
}
