/** Proposed links are receipts, not graph writes. Only the confirmation
 * endpoint can turn a saved conversation receipt into an overlay. */
export const KNOWLEDGE_LINK_TOOL = "propose_knowledge_links";
export const LINK_BATCH_LIMIT = 64;
export const LINK_REASON_LIMIT = 240;
export type LinkScope = "workspace" | "global";
export interface StudyLink {
	from: string;
	to: string;
	fromTitle: string;
	toTitle: string;
	reason: string;
}
export interface KnowledgeLinkProposal {
	kind: "knowledge-link-preview";
	id: string;
	scope: LinkScope;
	spaceId?: string;
	links: StudyLink[];
}

export function isLinkProposal(value: unknown): value is KnowledgeLinkProposal {
	const proposal = value as Partial<KnowledgeLinkProposal> | null;
	const valid = (s: unknown): s is string => typeof s === "string" && !!s.trim();
	return proposal?.kind === "knowledge-link-preview" && typeof proposal.id === "string" &&
		/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(proposal.id) &&
		(proposal.scope === "workspace" ? valid(proposal.spaceId) : proposal.scope === "global" && proposal.spaceId === undefined) &&
		Array.isArray(proposal.links) && proposal.links.length > 0 && proposal.links.length <= LINK_BATCH_LIMIT &&
		proposal.links.every(l => valid(l?.from) && valid(l.to) && l.from !== l.to && valid(l.fromTitle) &&
			valid(l.toTitle) && valid(l.reason) && l.reason.length <= LINK_REASON_LIMIT);
}
