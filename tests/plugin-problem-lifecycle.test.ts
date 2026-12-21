import test from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import { activeProblemOf, activeProblemOccurrenceOf, hasActiveProblemForCourseList, modelSolutionForConclude, pendingProblemDismissalOf, needsContinuation, type LhMessage } from "../src/core/native-messages.ts";
import { preparePluginProblemType, pluginProblemForCall } from "../src/core/plugin-problems.ts";

const definition = preparePluginProblemType({ id: "code", label: "Coding problem", contractVersion: 1,
  tool: { toolName: "coding_problem", description: "Pose code" }, problemSchema: Type.Object({ starter: Type.String() }), submissionSchema: Type.String() });
const input = { statement: "Implement f", mode: "composition", modelSolution: "The committed solution", payload: { starter: "function f() {}" } };
const snapshot = { protocolVersion: 1, problemId: "p-one", pluginId: "coding", typeId: "code", label: "Coding problem", contractVersion: 1,
  input, problemSchema: definition.problemSchema, submissionSchema: definition.submissionSchema, requiresSubmissionRefinement: false, requiresProcessing: true };
function pose(id = "call-p", error = false): LhMessage[] {
  return [ { id: "assistant-" + id, role: "assistant", content: [{ type: "toolCall", id, name: "coding_problem", arguments: input }] },
    { id: "result-" + id, role: "toolResult", toolCallId: id, toolName: "coding_problem", content: [{ type: "text", text: "Problem posed" }], isError: error, details: { pluginProblem: snapshot } } ] as unknown as LhMessage[];
}
const conclude = [ { id: "assistant-end", role: "assistant", content: [{ type: "toolCall", id: "call-end", name: "conclude", arguments: { outcome: "solved" } }] },
  { id: "result-end", role: "toolResult", toolCallId: "call-end", toolName: "conclude", content: [], isError: false } ] as unknown as LhMessage[];

test("acknowledged plugin poses share active state, exact occurrence and no-phantom-continuation semantics", () => {
  const messages = pose(), active = activeProblemOf(messages);
  assert.equal(active?.toolCallId, "call-p"); assert.deepEqual(active?.input, input);
  assert.equal(active?.pluginProblem?.problemId, "p-one");
  assert.deepEqual(activeProblemOccurrenceOf(messages), { messageId: "assistant-call-p", contentIndex: 0, toolCallId: "call-p", toolName: "coding_problem" });
  assert.equal(needsContinuation(messages), false);
  assert.equal(activeProblemOf(messages.slice(0,1)), null);
  assert.equal(activeProblemOf(pose("refused", true)), null);
});

test("native conclude closes a plugin problem and reveals its original committed solution", () => {
  const messages = [...pose(), ...conclude];
  assert.equal(activeProblemOf(messages), null);
  assert.equal(modelSolutionForConclude(messages, "call-end"), input.modelSolution);
});

test("a conclude reveal cannot join to a later pose in the same assistant batch", () => {
  const nextInput = { ...input, modelSolution: "Next problem's solution" };
  const batch = [{ id: "batch", role: "assistant", content: [
    { type: "toolCall", id: "call-end", name: "conclude", arguments: { outcome: "solved" } },
    { type: "toolCall", id: "next", name: "coding_problem", arguments: nextInput },
  ] }, conclude[1], { id: "next-ack", role: "toolResult", toolCallId: "next", toolName: "coding_problem", content: [], isError: false,
    details: { pluginProblem: { ...snapshot, problemId: "next-problem", input: nextInput } } }] as unknown as LhMessage[];
  const messages = [...pose(), ...batch];
  assert.equal(modelSolutionForConclude(messages, "call-end"), input.modelSolution);
  assert.equal(activeProblemOf(messages)?.pluginProblem?.problemId, "next-problem");
});

test("plugin poses supersede dismissed-problem markers without depending on a live registry", () => {
  const marker = { id: "dismissed", role: "custom", customType: "problem-dismissed", content: "", details: { problemCallId: "old" }, timestamp: 0 } as LhMessage;
  assert.equal(pendingProblemDismissalOf([marker]), "old");
  assert.equal(pendingProblemDismissalOf([marker, ...pose()]), null);
  assert.equal(activeProblemOf([...pose(), marker]), null);
});

test("pose details cannot bind to another call occurrence or an old repeated call id", () => {
  const messages = pose(), occurrence = { messageId: "assistant-call-p", contentIndex: 0, toolCallId: "call-p", toolName: "coding_problem" };
  assert.ok(pluginProblemForCall(messages, occurrence));
  assert.equal(pluginProblemForCall(messages, { ...occurrence, toolName: "other" }), null);
  const newer = { id: "new-assistant", role: "assistant", content: [{ type: "toolCall", id: "call-p", name: "coding_problem", arguments: input }] } as unknown as LhMessage;
  assert.equal(pluginProblemForCall([...messages, newer], { ...occurrence, messageId: "new-assistant" }), null);
});

test("active problem lookups retain first-assistant ownership for repeated legacy message ids", () => {
  const [owner, ack] = pose();
  const shadow = { ...owner, content: [{ type: "toolCall", id: "other-call", name: "coding_problem", arguments: input }] } as LhMessage;
  // Recent unrelated calls force the indexed path before the scan reaches
  // the repeated ID; the short fixtures exercise the direct lookup path.
  const recent = Array.from({ length: 20 }, (_, i) => [
    { role: "assistant", id: `recent-${i}`, content: [{ type: "toolCall", id: `read-${i}`, name: "read_file", arguments: {} }] },
    { role: "toolResult", id: `result-${i}`, toolCallId: `read-${i}`, toolName: "read_file", isError: false, content: [] },
  ]).flat() as unknown as LhMessage[];
  const filler = Array.from({ length: 390 }, (_, i) =>
    ({ role: "user", id: `text-${i}`, content: "ordinary transcript", timestamp: i })) as LhMessage[];
  for (const tail of [[], [...filler, ...recent]]) {
    assert.equal(activeProblemOf([shadow, owner!, ack!, ...tail]), null);
    assert.equal(hasActiveProblemForCourseList([shadow, owner!, ack!, ...tail]), false);
    assert.equal(activeProblemOf([owner!, ack!, shadow, ...tail])?.pluginProblem?.problemId, "p-one");
    assert.equal(hasActiveProblemForCourseList([owner!, ack!, shadow, ...tail]), true);
  }
});


test("indexed picker keeps one physical result batch for mixes of tools and legacy records", () => {
  const [owner, ack] = pose();
  const source = pose("later");
  const first = { ...owner, content: [
    { type: "text", text: "mixed" },
    { type: "toolCall", id: "call-p", name: "coding_problem", arguments: input },
    { type: "toolCall", id: "unrelated", name: "read_file", arguments: {} },
  ] } as LhMessage;
  const unrelated = { role: "toolResult", id: "noise", toolCallId: "unrelated", toolName: "read_file", content: [], isError: false } as unknown as LhMessage;
  const wrongName = { ...ack, id: "wrong-name", toolName: "different" } as LhMessage;
  const damaged = { ...ack, details: { pluginProblem: { protocolVersion: 0 } } } as LhMessage;
  const filler = Array.from({ length: 390 }, (_, i) =>
    ({ role: "user", id: `body-${i}`, content: "ordinary transcript", timestamp: i })) as LhMessage[];
  const recent = Array.from({ length: 20 }, (_, i) => [
    { role: "assistant", id: `assistant-${i}`, content: [{ type: "toolCall", id: `tool-${i}`, name: "read_file", arguments: {} }] },
    { role: "toolResult", id: `read-result-${i}`, toolCallId: `tool-${i}`, toolName: "read_file", isError: false, content: [] },
  ]).flat() as unknown as LhMessage[];
  const cases: [LhMessage[], boolean][] = [
    [[first, unrelated, wrongName, ack!, ...filler, ...recent], true],
    [[first, unrelated, source[0]!, ack!, ...filler, ...recent], false],
    [[first, damaged, ...filler, ...recent], false],
    [[...filler, ...recent, first, unrelated, wrongName, ack!], true],
  ];
  for (const [messages, expected] of cases) {
    assert.equal(activeProblemOf(messages) !== null, expected);
    assert.equal(hasActiveProblemForCourseList(messages), expected);
  }
});
