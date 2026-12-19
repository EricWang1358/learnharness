import assert from "node:assert/strict";
import test from "node:test";
import type { GraphNode } from "../../src/core/contracts/graph.ts";
import { dshGraphTool } from "../../src/server/dsh-graph.ts";
import { createPracticeLane } from "../../src/server/dsh-practice.ts";

const node = (id: string, name: string): GraphNode => ({
	id, name, statement: "hidden statement", aliases: ["hidden alias"], createdAt: "2026-12-10",
	provenance: [{ chatId: "src_a", messageId: "hidden message" }],
});
const sample = () => ({
	propositions: [node("n1", "概率分布"), node("n2", "独立性"), node("plan:c:3", "条件概率")],
	nodeSessions: { n1: ["src_a", "src_b", "c"], n2: ["src_a"], "plan:c:3": ["c"] },
	sessions: { c: "期末复习" },
	fileSources: { src_a: "D:\\private\\Stats.PDF", src_b: "/private/other/Stats.PDF" },
});

test("practice links an explicit unique topic but never guesses from a choice, solution, or duplicate name", async () => {
	const nodes = [...sample().propositions, node("n3", "独立性"), node("n1", "概率分布"), node("n1", "后续表述")];
	let enabled = true;
	const lane = createPracticeLane(() => nodes, () => enabled);
	lane.begin([], () => true);
	const problem = lane.tools.find(tool => tool.name === "problem")!;
	const prepare = (statement: string, target?: string[]) => problem.prepareArguments!({
		statement, target, mode: "recall", modelSolution: "知识点：概率分布",
	}) as { target?: string[] };
	assert.deepEqual(prepare("【知识点：概率分布】\n问题", [""]).target, ["n1"]);
	assert.equal(prepare("知识点：后续表述\n问题").target, undefined);
	assert.deepEqual(prepare("题目", ["独立性", "概率分布"]).target, ["n1"]);
	assert.deepEqual(prepare("题目", ["n3"]).target, ["n3"]);
	assert.equal(prepare("题目", ["独立性"]).target, undefined);
	assert.equal(prepare("考点：独立性\n问题").target, undefined);
	assert.equal(prepare("考点：新知识点\n问题").target, undefined);
	assert.equal(prepare("选出正确答案。\nA. 概率分布\nB. 其他").target, undefined);
	assert.equal(prepare("题目").target, undefined);
	enabled = false;
	assert.equal(prepare("知识点：概率分布\n问题").target, undefined);
	assert.equal((await problem.execute("bad", prepare("题目", ["unknown"]))).isError, true);
	assert.equal((await problem.execute("ok", prepare("题目", [""]))).terminate, true);
	lane.end();
});

test("global lookup maps every source, preserves distinct same-name files, and only exports names and IDs", async () => {
	const tool = dshGraphTool(() => true, sample);
	const result = await tool.execute("lookup", { query: "概率分布" });
	assert.deepEqual(result.details, {
		totalNodes: 3, totalFiles: 2, matchingNodes: 1, nextOffset: null,
		nodes: [{ id: "n1", name: "概率分布", sourceIds: ["src_a", "src_b", "c"] }],
		sources: [
			{ id: "src_a", kind: "file", name: "Stats.PDF" },
			{ id: "src_b", kind: "file", name: "Stats.PDF" },
			{ id: "c", kind: "course", name: "期末复习" },
		],
	});
	assert.doesNotMatch(JSON.stringify(result), /private|hidden/);
	for (const [query, names] of [
		[" stats.pdf ", ["概率分布", "独立性"]], ["期末", ["概率分布", "条件概率"]],
		["Ｎ２", ["独立性"]], ["src_b", ["概率分布"]], ["hidden", []], ["private", []],
	] as const) {
		const page = (await tool.execute("search", { query })).details;
		assert.deepEqual(page.nodes.map((n: { name: string }) => n.name), names);
		assert.equal(page.matchingNodes, names.length);
	}
});

test("pagination resumes within a node's sources and includes nodes without a surviving source", async () => {
	const entries = Array.from({ length: 65 }, (_, i) => ["src_" + i, "/private/file-" + i + ".pdf"]);
	const tool = dshGraphTool(() => true, () => ({
		propositions: [node("n1", "A"), node("n2", "B")], sessions: {},
		nodeSessions: { n1: entries.map(([id]) => id!) }, fileSources: Object.fromEntries(entries),
	}));
	let offset = 0;
	const seen: string[] = [];
	for (;;) {
		const page = (await tool.execute("page", { offset })).details;
		assert.equal(page.matchingNodes, 2);
		assert.ok(page.sources.length <= 20);
		seen.push(...page.nodes[0].sourceIds);
		if (page.nextOffset === null) {
			assert.deepEqual(page.nodes.at(-1), { id: "n2", name: "B", sourceIds: [] });
			break;
		}
		assert.ok(page.nextOffset > offset && page.nextOffset <= entries.length);
		offset = page.nextOffset;
	}
	assert.deepEqual(seen, entries.map(([id]) => id));
});

test("lookup is lazy and honors live revocation without confusing an empty map with a read failure", async () => {
	let enabled = true, reads = 0;
	const tool = dshGraphTool(() => enabled, () => {
		reads++;
		if (reads === 1) return { ...sample(), propositions: [], nodeSessions: {}, sessions: {}, fileSources: {} };
		if (reads === 2) return sample();
		throw new Error("private path");
	});
	assert.equal(reads, 0);
	assert.equal((await tool.execute("empty", {})).details.totalNodes, 0);
	enabled = false;
	assert.match((await tool.execute("off", {})).details, /disabled/);
	assert.equal(reads, 1);
	enabled = true;
	assert.equal((await tool.execute("fresh", {})).details.totalNodes, 3);
	const error = await tool.execute("fail", {});
	assert.match(error.details, /could not be read/);
	assert.doesNotMatch(JSON.stringify(error), /private path/);
});
