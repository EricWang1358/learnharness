import fs from "node:fs";
import path from "node:path";
import type { GraphSnapshot } from "../core/contracts/graph.ts";
import { isLinkProposal, type KnowledgeLinkProposal } from "../core/knowledge-links.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { courses, requireCourse, validId } from "./dsh-workspaces.ts";
import { linkCandidates, type StudyGraph } from "./dsh-graph-links.ts";

interface Batch { chatId: string; proposal: KnowledgeLinkProposal }

/** Keep confirmations apart from the extraction ledgers, chat messages,
 * layout and course metadata. Confirmation is one synchronous atomic write. */
export class StudyLinkStore {
	readonly location: string;
	constructor(readonly folder: string) {
		this.location = path.join(/* turbopackIgnore: true */ folder, "study-links.json");
	}
	private read(): Batch[] {
		if (!fs.existsSync(this.location)) return [];
		const data = JSON.parse(fs.readFileSync(this.location, "utf8"));
		requireCourse(data?.version === 1 && Array.isArray(data.batches) &&
			data.batches.every((b: Batch) => validId(b?.chatId) && isLinkProposal(b?.proposal)), "无法读取串联记录，原记录已保留。", 500);
		return data.batches;
	}
	private write(batches: Batch[]) {
		fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
		writeFileAtomicSync(this.location, JSON.stringify({ version: 1, batches }), { mode: 0o600 });
	}
	saved(chatId: string, id: string) {
		return this.read().some(b => b.chatId === chatId && b.proposal.id === id);
	}
	confirm(chatId: string, proposal: KnowledgeLinkProposal, graph: StudyGraph) {
		const batches = this.read();
		if (batches.some(b => b.chatId === chatId && b.proposal.id === proposal.id)) return;
		requireCourse(proposal.scope === graph.scope && (graph.scope !== "workspace" || graph.spaceId === proposal.spaceId),
			"工作区已变更，请重新生成串联建议。", 409);
		const current = linkCandidates(graph.view, proposal.links);
		requireCourse(current.length === proposal.links.length && current.every((l, i) => {
			const expected = proposal.links[i]!;
			return l.from === expected.from && l.to === expected.to && l.fromTitle === expected.fromTitle && l.toTitle === expected.toTitle;
		}), "图谱已变化，这批虚线未保存。请重新生成串联建议。", 409);
		this.write([...batches, { chatId, proposal }]);
	}
	undo(chatId: string, id: string) {
		const batches = this.read();
		const kept = batches.filter(b => b.chatId !== chatId || b.proposal.id !== id);
		if (kept.length !== batches.length) this.write(kept);
	}
	/** Only project links whose ends are both still in this exact view.
	 * A later real arrow supersedes a dashed association while present. */
	overlay(view: GraphSnapshot) {
		let batches: Batch[];
		try { batches = this.read(); }
		catch { return; } // A damaged optional overlay must not hide the underlying graph.
		if (!batches.length) return;
		const titles = new Map(view.nodes.map(n => [n.id, n.name]));
		const key = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);
		const seen = new Set([...view.logicalEdges, ...view.edges].map(e => key(e.from, e.to)));
		for (const { proposal } of batches) for (const { from, to, reason, fromTitle, toTitle } of proposal.links) {
			if (titles.get(from) !== fromTitle || titles.get(to) !== toTitle || seen.has(key(from, to))) continue;
			seen.add(key(from, to));
			(view.studyLinks ??= []).push({ from, to, reason });
		}
	}
}
export const studyLinks = new StudyLinkStore(courses.folder);
