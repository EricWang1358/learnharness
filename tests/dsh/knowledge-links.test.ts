import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { GraphNode, GraphSnapshot } from "../../src/core/contracts/graph.ts";
import { isLinkProposal } from "../../src/core/knowledge-links.ts";
import { dshLinkTool, linkCandidates, studyLinkScope, titleTopology, type StudyGraph } from "../../src/server/dsh-graph-links.ts";
import { dshGraphTool } from "../../src/server/dsh-graph.ts";
import { StudyLinkStore } from "../../src/server/study-link-store.ts";

const row = (id: string, name = id): GraphNode => ({
	id, name, statement: "not a title", aliases: ["not a label"], createdAt: "2026-12-15",
	provenance: [{ chatId: "src_hidden", messageId: "hidden-message" }],
});
function sample() {
	const propositions = [row("nA", "图搜索"), row("nB", "最短路"), row("nC", "优先队列"), row("p1", "堆"),
		row("p2", "数组"), row("nD", "缓存"), row("nE", "缓存")];
	return { propositions, nodes: [...propositions, row("imp", "hidden junction")],
		edges: [{ from: "nA", to: "imp" }, { from: "nB", to: "imp" }, { from: "imp", to: "nC" }, { from: "p1", to: "p2" }],
		logicalEdges: [{ from: "nA", to: "nC" }, { from: "nB", to: "nC" }],
		courseTopics: { p1: [], p2: [] }, chains: [], fileSources: { src_hidden: "secret.pdf" },
	} as unknown as GraphSnapshot;
}
const graph = (view = sample()): StudyGraph => ({ view, scope: "workspace", spaceId: "spaceA" });
const pair = { from: "优先队列", to: "堆", reason: "比较用二叉堆和数组实现优先队列的代价。" };
const extra = { from: "p2", to: "nD", reason: "分析数组访问的局部性。" };
async function preview(g: StudyGraph, links = [pair]) {
	const result = await dshLinkTool(() => g).execute("call", { links });
	assert.match(JSON.stringify(result.content), /preview_only/);
	assert.doesNotMatch(JSON.stringify(result.content), /spaceA|hidden|secret|statement/);
	assert.ok(isLinkProposal(result.details));
	return result.details;
}

test("scope is local by default and only explicit graph linking in this turn widens it", () => {
	for (const prompt of ["把工作区里的知识点串起来", "找出可以连一连的子图", "把全局变量与局部变量这两个节点用虚线连起来",
		"只用本工作区，不要查全局图谱，串联知识点", "Connect the disconnected graph nodes",
		"串联本工作区里跟全局锁相关的知识点", "Connect nodes about global attention", "能帮我串联这些知识点吗？"]) {
		assert.equal(studyLinkScope(prompt), "workspace", prompt);
	}
	for (const prompt of ["帮我串联全局图谱里不同的连通分量", "用所有工作区的知识点画虚线", "Connect global knowledge graph nodes",
		"帮我把全局的知识图谱里的节点串起来", "请给全局图谱的子图补几条虚线"]) {
		assert.equal(studyLinkScope(prompt), "global", prompt);
	}
	for (const prompt of ["全局知识点关联了哪些文件？", "考考我", "图谱里有几个连通分量", "不要串联知识点", "继续",
		"全局图谱里虚线是什么意思？", "不要把全局图谱的两个节点连起来", "图谱里已经连接了哪些节点？",
		"解释一下图谱中如何连接两个节点", "What does a dashed link mean between two nodes?", "帮我画虚线边框"]) {
		assert.equal(studyLinkScope(prompt), undefined, prompt);
	}
});

test("title-only query includes the graph structure and groups without hidden fields or file lookup", async () => {
	const view = sample();
	view.studyLinks = [{ ...extra }];
	const tool = dshGraphTool(() => true, () => assert.fail("must not widen to normal global lookup"), () => graph(view));
	const result = await tool.execute("query", {});
	const body = JSON.stringify(result.details);
	assert.doesNotMatch(body, /statement|hidden|not a|secret|courseTopics|分析数组/);
	const answer = titleTopology(graph(view));
	assert.deepEqual(result.details, answer);
	assert.equal(answer.totalGroups, 3);
	assert.deepEqual(answer.arrows, [["nA", "nC"], ["nB", "nC"], ["p1", "p2"]]);
	assert.deepEqual(answer.dashed, [["p2", "nD"]]);
	assert.equal(answer.nodes[1]?.[2], answer.nodes[0]?.[2]);
	assert.equal(titleTopology(graph(view), "缓存").nodes.length, 2);
	assert.equal(titleTopology(graph(view), "NA").nodes[0]?.[0], "nA");
	const many = graph({ ...view, propositions: Array.from({ length: 290 }, (_, i) => row("node" + i)) });
	const next = titleTopology(many);
	assert.equal(next.nextOffset, next.nodes.length);
	assert.equal(titleTopology(many, "", next.nextOffset!).nodes[0]?.[0], "node" + next.nodes.length);
});

test("one call returns a preview, omitting invalid, ambiguous, self, reversed and already connected pairs", async () => {
	const g = graph();
	const receipt = await preview(g, [
		{ ...pair, to: "nB" }, { ...pair, to: "缓存" }, { ...pair, from: "unknown" },
		{ ...pair, from: "p1" }, { ...pair, reason: "   " }, pair,
		{ ...pair, from: "p1", to: "nC" }, { ...pair, from: "nA", to: "p2" }, extra,
	]);
	assert.deepEqual(receipt.links.map(l => [l.from, l.to]), [["nC", "p1"], ["p2", "nD"]]);
	assert.equal(receipt.spaceId, "spaceA");
	assert.equal(g.view.studyLinks, undefined);
	assert.deepEqual(linkCandidates({ ...g.view, studyLinks: receipt.links }, [pair, extra]), []);
	const disabled = await dshLinkTool(() => undefined).execute("no", { links: [pair] });
	assert.equal(isLinkProposal(disabled.details), false);
});

test("confirmation is atomic, survives reopening and undo is restricted to just that conversation and batch", async t => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "lh-study-link-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	const store = new StudyLinkStore(dir);
	const g = graph();
	const first = await preview(g);
	const second = await preview(g, [extra]);
	assert.equal(existsSync(store.location), false);
	assert.throws(() => store.confirm("lesson", first, { scope: "global", view: sample() }), /工作区/);
	const changed = sample();
	changed.propositions[3]!.name = "修改过的标题";
	assert.throws(() => store.confirm("lesson", first, graph(changed)), /图谱已变化/);
	const stale = await preview(g, [pair, extra]);
	assert.throws(() => store.confirm("lesson", stale, graph({ ...sample(), studyLinks: [extra] })), /图谱已变化/);
	assert.equal(existsSync(store.location), false);
	store.confirm("lesson", first, g);
	store.confirm("lesson", first, g);
	store.confirm("lesson", second, g);
	const reopened = new StudyLinkStore(dir);
	assert.ok(reopened.saved("lesson", first.id));
	reopened.undo("other", first.id);
	const view = sample();
	reopened.overlay(view);
	assert.equal(view.studyLinks?.length, 2);
	const { studyLinks, ...rest } = view;
	assert.deepEqual(rest, sample(), "no changes to arrows, reasoning, or grades");
	reopened.undo("lesson", first.id);
	assert.equal(reopened.saved("lesson", first.id), false);
	const after = sample();
	store.overlay(after);
	assert.deepEqual(after.studyLinks, studyLinks?.slice(1));
	const hidden = sample();
	hidden.nodes = hidden.nodes.filter(n => n.id !== extra.to);
	store.overlay(hidden);
	assert.equal(hidden.studyLinks, undefined);
	const bytes = readFileSync(store.location, "utf8");
	writeFileSync(store.location, bytes.slice(0, -2));
	store.overlay(sample());
	assert.throws(() => store.undo("lesson", second.id));
	assert.equal(readFileSync(store.location, "utf8"), bytes.slice(0, -2));
});
