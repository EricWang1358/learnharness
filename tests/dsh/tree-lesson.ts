export const model = { provider: "classroom", model: "tutor" };
export const noteName = "binary-tree-course.md";
export const q1 = {
	question: "A 的左孩子是 B，右孩子是 C；B 的右孩子是 D。A 有几个直接孩子？",
	options: [{ value: "two_direct", label: "两个（B 和 C）" }, { value: "three_direct", label: "三个（B、C、D）" }],
	correctAnswer: "two_direct",
	explanation: "D 隔着 B，是孙节点，不是 A 的直接孩子。",
};
export const feedback = "你把 D 也算进了直接孩子。A 直接连 B、C；D 直接连的是 B。";
export const transfer = {
	type: "check", nodeId: "height",
	question: "沿最长路径 A→B→D，按边数算出的树高是多少？",
	options: [{ value: "two_edges", label: "两条边" }, { value: "three_nodes", label: "三条边" }],
	correctAnswer: "two_edges",
	explanation: "路径有三个节点，但只走两段：A→B、B→D。",
};
export const secondFeedback = "正确。A→B→D 有三个节点，但树高按两条边算。";
export const note = "# 二叉树课笔记\n\n- A 的直接孩子是 B、C；D 是 A 的孙节点。\n- A→B→D 有三个节点、两条边；树高是 2。\n";
export const plan = [
	{ name: "probe", id: "tree-diagnostic", input: q1 },
	{ name: "probe_done", id: "tree-diagnostic-complete", text: feedback,
		input: { assessment: { strands: [{ strand: "直接孩子与树高", assessment: "初次把孙节点计入；已纠正直接孩子，转而按边算树高。" }] } } },
	{ calls: [
		{ name: "plan_init", id: "tree-plan", input: { mermaid: "graph TD\nchildren[直接孩子] --> height[按边算树高]" } },
		{ name: "quiz", id: "tree-transfer", input: transfer },
	] },
	{ name: "write", id: "tree-unasked", input: { file_path: noteName, content: note } },
	secondFeedback,
	{ name: "write", id: "tree-write", input: { file_path: noteName, content: note } },
	429 as const, // original DSH retries the present step, never the completed create
	{ name: "present", id: "tree-present", input: { files: [{path: noteName}] } },
	"本课笔记已创建并呈现。",
];
