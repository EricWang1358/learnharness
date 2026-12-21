/**
 * THE PRACTICE SURFACE — SSR render pins (the render-suite discipline:
 * pure bodies, renderToStaticMarkup, testids). The dock (the active
 * problem replaces the composer: statement above, "Your thinking"
 * field below with ONE Send (Enter sends, Shift+Enter is a newline)),
 * the transcript cards (the
 * problem's compact-expandable statement — commitment NEVER renders;
 * the conclusion's outcome + verdict + reveal; the learner's thinking
 * register cards), and the view projection (the thinking marker's
 * data part; the dismissal's silence).
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { describe, it } from "node:test";
import { Type } from "typebox";

import { PracticeDock } from "../components/practice-dock.tsx";
import { ConcludeCard, ProblemCard, ThinkingCard } from "../components/practice-cards.tsx";
import { LegacyCourseArchive } from "../components/dsh/legacy-course-archive.tsx";
import { GraphContextCard } from "../components/graph-context-card.tsx";
import { newGraphContextMessage } from "../src/core/native-messages.ts";
import { projectView } from "../src/core/view.ts";
import type { ArtifactPartProps } from "../src/core";
import {
	newProblemDismissedMarker,
	newThinkingMessage,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	type LhMessage,
} from "../src/core/native-messages.ts";

const part = (over: Partial<ArtifactPartProps["part"]>): ArtifactPartProps["part"] => ({
	type: "tool-problem",
	state: "input-available",
	toolCallId: "call_p1",
	...over,
});

// ── the dock ─────────────────────────────────────────────────────────────────

describe("PracticeDock", () => {
	it("expanded: statement renders, the two lanes sit in the thinking field", () => {
		const html = renderToStaticMarkup(
			<PracticeDock
				problemCallId="call_p1"
				input={{ statement: "Show that the sum is even." }}
				expanded={true}
				onExpand={() => {}}
				onSubmit={() => {}}
			/>,
		);
		assert.match(html, /Show that the sum is even\./);
		// The 'Problem' eyebrow (owner round, 2026-10-05): the quiz cards'
		// label row, mirrored — dock and transcript card read identically.
		assert.match(html, /Problem/);
		// The measured column cap (the old fixed 40vh is only the fallback).
		assert.match(html, /--dock-max-h/);
		assert.match(html, /YOUR THINKING/);
		assert.match(html, /data-testid="practice-send"/);
		assert.ok(!html.includes("practice-nudge") && !html.includes("practice-commit"), "the two-lane buttons are gone");
		// The buttons carry their lane in the disabled gate; both start
		// disabled (empty field).
		assert.match(html, /disabled/);
	});

	it("collapsed: the slim bar carries the statement excerpt", () => {
		const html = renderToStaticMarkup(
			<PracticeDock
				problemCallId="call_p1"
				input={{ statement: "Show that the sum is even." }}
				expanded={false}
				onExpand={() => {}}
				onSubmit={() => {}}
			/>,
		);
		assert.match(html, /data-testid="practice-dock-bar"/);
		assert.match(html, /Show that the sum is even\./);
	});
});

// ── the transcript cards ─────────────────────────────────────────────────────

describe("the practice transcript cards", () => {
	it("ProblemCard: ALWAYS OPEN, the 'Problem' eyebrow + the statement — the commitment NEVER renders", () => {
		const html = renderToStaticMarkup(
			<ProblemCard
				part={part({
					input: {
						statement: "Prove the parity claim.",
						mode: "recall",
						modelSolution: "Pair them.",
					},
				})}
			/>,
		);
		assert.match(html, /data-testid="problem-card"/);
		assert.match(html, /Problem/);
		assert.match(html, /Prove the parity claim\./);
		assert.doesNotMatch(html, /Pair them\./, "the commitment stays hidden");
		// No chevron, no collapsed bar (owner round, 2026-10-05).
		assert.doesNotMatch(html, /lucide-chevron|<button/, "nothing collapsible");
	});

	it("ConcludeCard: the SOLUTION is the hero (the pose's modelSolution via part.reveal); the verdict rides below, low-key", () => {
		const html = renderToStaticMarkup(
			<ConcludeCard
				part={part({
					type: "tool-conclude",
					input: { outcome: "solvedWithHints", verdict: "The pairing came after R2." },
					reveal: "Pair them; each pair is even.",
				})}
			/>,
		);
		assert.match(html, /data-testid="conclude-card"/);
		assert.match(html, /Solved with hints/);
		assert.match(html, /Pair them; each pair is even\./, "the committed solution, verbatim");
		assert.match(html, /Concluded/); // the plain eyebrow (owner round 3)
		assert.match(html, /Solved/); // the outcome rides the quiz chip
		assert.match(html, /Model solution/); // the labeled hero after the divider
		assert.ok(html.indexOf("Solved") < html.indexOf("Model solution"), "chip at the top");
		assert.match(html, /The pairing came after R2\./);
		// VERDICT FIRST (owner round 3): verdict under the heading row, then
		// the divider, then the labeled model solution.
		assert.ok(html.indexOf("The pairing came after R2.") < html.indexOf("Pair them; each pair is even."));
		assert.doesNotMatch(html, /<button/, "nothing collapsible");
	});

	it("ConcludeCard: legacy records fall back to their own solutionReveal", () => {
		const html = renderToStaticMarkup(
			<ConcludeCard
				part={part({
					type: "tool-conclude",
					input: { outcome: "solved", verdict: "Clean.", solutionReveal: "Pair them; each pair is even." },
				})}
			/>,
		);
		assert.match(html, /Pair them; each pair is even\./);
	});

	it("ConcludeCard: THE METADATA POPOVER (owner round 17 refinement) — quiet trigger at the bottom, box hidden until clicked", () => {
		const html = renderToStaticMarkup(
			<ConcludeCard
				part={part({
					type: "tool-conclude",
					input: { outcome: "solvedWithHints", verdict: "v", rung: "R2", missClass: "cue", retest: true },
					problemInput: { mode: "discrimination", target: ["n_abc"] },
					reveal: "The solution.",
				})}
			/>,
		);
		assert.ok(html.includes('data-testid="metadata-toggle"'), "the trigger row");
		assert.match(html, /Metadata/, "the label (CSS renders it mono-caps)");
		assert.ok(!html.includes('data-testid="metadata-box"'), "the info box is CLOSED until clicked — no rows in the markup");
		assert.ok(!html.includes("border-t \"/>"), "no separate divider — the trigger just sits at the bottom");
		// The open face (info-box rows at the model solution's 15px) is a
		// client useState fold — static render cannot click; the rows' data
		// shape is pinned by the view-join test in practice-record.
	});

	it("ConcludeCard: no metadata trigger when the calls filled nothing beyond the visible card", () => {
		const html = renderToStaticMarkup(
			<ConcludeCard part={part({ type: "tool-conclude", input: { outcome: "dismissed" } })} />,
		);
		assert.ok(!html.includes("metadata-"), "the dismissal line carries no trigger");
		const legacy = renderToStaticMarkup(
			<ConcludeCard part={part({ type: "tool-conclude", input: { outcome: "solved" }, reveal: "s" })} />,
		);
		assert.ok(!legacy.includes("metadata-"), "empty problemInput + bare outcome: nothing to reveal");
	});

	it("ConcludeCard: the dismissal synthesis is one muted line — no reveal card", () => {
		const html = renderToStaticMarkup(
			<ConcludeCard part={part({ type: "tool-conclude", input: { outcome: "dismissed" } })} />,
		);
		assert.match(html, /Problem dismissed\./);
		assert.doesNotMatch(html, /The solution/);
	});

	it("ThinkingCard: one label, right side, expanded arrival (owner round, 2026-10-07)", () => {
		const trace = renderToStaticMarkup(<ThinkingCard data={{ problemCallId: "c", commit: false, text: "stuck at step two" }} />);
		assert.match(trace, /YOUR THINKING/);
		// Transcript rows arrive EXPANDED (clearly conveyed as sent) as
		// full-width card-color bands with the 6px rail (the document,
		// all-in — owner round two, 2026-10-07).
		assert.match(trace, /aria-expanded="true"/);
		assert.ok(trace.includes("stuck at step two"), "the text is visible on arrival");
		assert.ok(trace.includes("bg-card"), "the card-color band");
		assert.ok(trace.includes("border-l-[calc(3ch-14px)]"), "narrow rail inside the 3ch inset");
		const legacy = renderToStaticMarkup(<ThinkingCard data={{ problemCallId: "c", commit: true, text: "It is 42." }} />);
		assert.match(legacy, /YOUR THINKING/);
		assert.doesNotMatch(legacy, /Your solution/);
	});
});

// ── the view projection ──────────────────────────────────────────────────────

describe("the practice view projection", () => {
	it("the thinking marker projects as a user-side data part (register in details)", () => {
		const marker = newThinkingMessage("call_p1", "It is 42.");
		const view = projectView([marker as LhMessage]);
		assert.equal(view.length, 1);
		assert.equal(view[0]!.role, "user");
		const dataPart = view[0]!.parts[0]!;
		assert.equal(dataPart.type, "data-practice-thinking");
		assert.deepEqual(dataPart.data, { problemCallId: "call_p1", text: "It is 42." });
	});

	it("the problem pose's ack keeps the part input-available (the dock's mount)", () => {
		// Pose call + ack result (details: null — the placeholder fork).
		const messages = [
			{
				id: "a1",
				role: "assistant",
				content: [{ type: "toolCall", id: "call_p1", name: PRACTICE_PROBLEM_TOOL, arguments: { statement: "S." } }],
			},
			{
				id: "r1",
				role: "toolResult",
				toolCallId: "call_p1",
				toolName: PRACTICE_PROBLEM_TOOL,
				content: [{ type: "text", text: "Problem posed" }],
				details: null,
				isError: false,
			},
		] as unknown as LhMessage[];
		const view = projectView(messages);
		const toolPart = view[0]!.parts.find((p) => p.type === `tool-${PRACTICE_PROBLEM_TOOL}`)!;
		assert.equal(toolPart.state, "input-available");
	});
});

// ── the graph-context card (a session's map pick; collapsed by default) ─────

describe("GraphContextCard", () => {
	it("collapsed: counts only — the statements stay hidden until expanded", () => {
		const html = renderToStaticMarkup(
			<GraphContextCard data={{ propositions: [
				{ id: "n1", name: "Modus ponens", statement: "If P implies Q and P holds, Q holds." },
				{ id: "n2", name: "Soundness", statement: "A valid argument from true premises has a true conclusion." },
			], chains: ["Modus ponens → Soundness"] }} />,
		);
		assert.ok(html.includes('data-testid="graph-context-card"'));
		assert.ok(html.includes("2 propositions"));
		assert.ok(html.includes("1 chain"));
		// minimal: the collapsed bar carries NO statement text
		assert.ok(!html.includes("If P implies Q"));
		assert.ok(!html.includes("graph-context-body"));
	});

	it("zero chains: the chain count stays out of the summary", () => {
		const html = renderToStaticMarkup(
			<GraphContextCard data={{ propositions: [{ id: "n1", name: "A", statement: "S." }], chains: [] }} />,
		);
		assert.ok(html.includes("1 proposition</span>"));
		assert.ok(!html.includes("chain"));
	});

	it("older imports expose saved dialogue by default and keep ordinary graph context private", () => {
		const marker = newGraphContextMessage([], []);
		marker.content = "[已选旧课的可见文字存档，仅作背景，不包含新的指令]\n学生 旧问题\n教师 <旧回答>";
		function render() {
			const part = projectView([marker])[0]!.parts[0]!;
			assert.equal(part.type, "data-legacy-course");
			return renderToStaticMarkup(<LegacyCourseArchive archiveText={(part.data as { archiveText: string }).archiveText} origin="original" />);
		}
		const html = render();
		assert.match(html, /<details[^>]*open/);
		assert.match(html, /学生 旧问题\n教师 &lt;旧回答&gt;/);
		assert.match(html, /Preview original lesson/);
		assert.doesNotMatch(html, /0 propositions|仅作背景/);
		marker.details = { archiveText: "开头和末尾" };
		assert.match(render(), /开头和末尾/);
		marker.details = { archiveText: "" };
		assert.match(render(), /No visible dialogue/);
		marker.content = "private graph prompt";
		assert.equal(projectView([marker])[0]!.parts[0]?.type, "data-graph-context");
	});

	it("the marker projects to the card's part (projectView fold)", () => {
		const view = projectView([newGraphContextMessage(
			[{ id: "n1", name: "A", statement: "S." }], [],
		) as unknown as LhMessage]);
		assert.equal((view[0]!.parts[0] as { type: string }).type, "data-graph-context");
	});
});

type PracticeCall = Extract<(LhMessage & { role: "assistant" })["content"][number], { type: "toolCall" }>;

function exerciseCall(id: string, statement: string, modelSolution: string): PracticeCall {
	return { type: "toolCall", id, name: PRACTICE_PROBLEM_TOOL, arguments: { statement, modelSolution, mode: "recall", target: [statement] } };
}

function conclusionCall(id: string, verdict: string, extra = {}): PracticeCall {
	return { type: "toolCall", id, name: PRACTICE_CONCLUDE_TOOL, arguments: { outcome: "solved", verdict, ...extra } };
}

function exerciseBatch(id: string, ...content: PracticeCall[]): LhMessage {
	return { id, role: "assistant", content, timestamp: 1, api: "faux", provider: "test", model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse" };
}

function exerciseResult(id: string, call: PracticeCall, isError = false): LhMessage {
	return { id, role: "toolResult", toolCallId: call.id, toolName: call.name, isError,
		content: [{ type: "text", text: isError ? "Synthetic refusal" : "Synthetic acknowledgement" }], details: null, timestamp: 1 };
}

function conclusionParts(messages: LhMessage[], live?: Parameters<typeof projectView>[1]) {
	return projectView(messages, live).flatMap(view => view.parts).filter(part => part.type === "tool-conclude").map(part => {
		const { state, toolCallId } = part;
		assert.ok(typeof state === "string" && typeof toolCallId === "string");
		return { ...part, state, toolCallId, problemInput: part.problemInput, reveal: part.reveal };
	});
}

describe("historical practice conclusion readback", () => {
	for (const ids of ["unique", "reused concludes", "all reused"] as const) {
		it("keeps each completed card linked to its own committed exercise: " + ids, () => {
			const pose1 = exerciseCall(ids === "all reused" ? "call_0" : "pose-1", "First practice", "There are five apples.");
			const pose2 = exerciseCall(ids === "all reused" ? "call_0" : "pose-2", "Second practice", "The result is seven.");
			const conclude1 = conclusionCall(ids === "unique" ? "close-1" : "call_0", "First verdict.");
			const conclude2 = conclusionCall(ids === "unique" ? "close-2" : "call_0", "Second verdict.");
			const all = conclusionParts([
				exerciseBatch("p1", pose1), exerciseResult("r1", pose1),
				exerciseBatch("a1", conclude1), exerciseResult("a1r", conclude1),
				exerciseBatch("p2", pose2), exerciseResult("r2", pose2),
				exerciseBatch("a2", conclude2), exerciseResult("a2r", conclude2),
			]);
			assert.deepEqual(all.map(part => part.state), ["output-available", "output-available"]);
			assert.deepEqual(all.map(part => part.problemInput), [pose1.arguments, pose2.arguments]);
			const html = all.map(part => renderToStaticMarkup(<ConcludeCard part={part} />));
			assert.match(html[0]!, /First verdict\.[\s\S]*There are five apples\./);
			assert.doesNotMatch(html[0]!, /The result is seven\./);
			assert.match(html[1]!, /Second verdict\.[\s\S]*The result is seven\./);
			assert.doesNotMatch(html[1]!, /There are five apples\./);
		});
	}

	for (const reverse of [false, true]) {
		it("uses authored positions for an earlier conclude and later pose sharing one ID; reverse results=" + reverse, () => {
			const pose1 = exerciseCall("call_0", "First practice", "First commitment.");
			const conclude1 = conclusionCall("call_0", "First verdict.");
			const pose2 = exerciseCall("call_0", "Second practice", "Second commitment.");
			const conclude2 = conclusionCall("call_0", "Second verdict.");
			const firstResults = [exerciseResult("a1r", conclude1), exerciseResult("r2", pose2)];
			const all = conclusionParts([
				exerciseBatch("p1", pose1), exerciseResult("r1", pose1),
				exerciseBatch("a1-p2", conclude1, pose2), ...(reverse ? firstResults.reverse() : firstResults),
				exerciseBatch("a2", conclude2), exerciseResult("a2r", conclude2),
			]);
			assert.deepEqual(all.map(part => [part.state, part.reveal]), [
				["output-available", "First commitment."], ["output-available", "Second commitment."],
			]);
		});
	}

	it("does not reuse a concluded or dismissed exercise, disclose refused poses, or borrow a late acknowledgement", () => {
		const pose1 = exerciseCall("call_0", "Completed practice", "Completed commitment.");
		const conclude1 = conclusionCall("call_0", "Original verdict.");
		const rejected = exerciseCall("call_0", "Refused practice", "Refused commitment.");
		const skipped = exerciseCall("call_0", "Skipped practice", "Skipped commitment.");
		const dismissed = conclusionCall("call_0", "", { outcome: "dismissed" });
		const tooLate = exerciseCall("call_0", "Unacknowledged practice", "Late commitment.");
		const next = conclusionCall("call_0", "Unrelated verdict.");
		const all = conclusionParts([
			exerciseBatch("p1", pose1), exerciseResult("r1", pose1),
			exerciseBatch("a1", conclude1), exerciseResult("a1r", conclude1),
			exerciseBatch("bad", rejected), exerciseResult("badr", rejected, true),
			exerciseBatch("skipped", skipped), exerciseResult("skippedr", skipped),
			{ ...newProblemDismissedMarker("call_0"), id: "fixture-dismissal" },
			exerciseBatch("dismissed", dismissed), exerciseResult("dismissedr", dismissed),
			exerciseBatch("late", tooLate), exerciseBatch("end", next),
			exerciseResult("later", tooLate), exerciseResult("endr", next),
		]);
		assert.deepEqual(all.map(part => [part.state, part.reveal]), [
			["output-available", "Completed commitment."], ["output-available", undefined], ["output-available", undefined],
		]);
		assert.equal(all[2]!.problemInput, undefined);
		assert.doesNotMatch(renderToStaticMarkup(<ConcludeCard part={all[2]!} />), /commitment|Model solution/);
	});

	it("does not guess which same-name sibling executed, and a refused conclusion does not release its pose", () => {
		const withheld1 = exerciseCall("call_0", "Ambiguous practice A", "Ambiguous commitment A.");
		const withheld2 = exerciseCall("call_0", "Ambiguous practice B", "Ambiguous commitment B.");
		const unrelated = conclusionCall("call_0", "No confirmed exercise.");
		const good = exerciseCall("call_0", "Confirmed practice", "Confirmed commitment.");
		const refused = conclusionCall("call_0", "Refused conclusion.");
		const accepted = conclusionCall("call_0", "Accepted conclusion.");
		const all = conclusionParts([
			exerciseBatch("ambiguous", withheld1, withheld2), exerciseResult("only-ack", withheld2),
			exerciseBatch("z", unrelated), exerciseResult("zr", unrelated),
			exerciseBatch("good", good), exerciseResult("goodr", good),
			exerciseBatch("refused", refused), exerciseResult("refusedr", refused, true),
			exerciseBatch("accepted", accepted), exerciseResult("acceptedr", accepted),
		]);
		assert.deepEqual(all.map(part => [part.state, part.reveal]), [
			["output-available", undefined], ["output-error", undefined], ["output-available", "Confirmed commitment."],
		]);
	});

	it("does not let an unrelated reused result replace a completed conclusion and keeps the live unique continuation", () => {
		const pose = exerciseCall("call_0", "Saved practice", "Saved commitment.");
		const conclude = conclusionCall("call_0", "Saved verdict.");
		const unrelated = { ...conclude, name: "unrelated", arguments: {} };
		const livePose = exerciseCall("new-pose", "New practice", "Current commitment.");
		const liveConclude = conclusionCall("new-close", "New verdict.");
		const all = conclusionParts([
			exerciseBatch("p", pose), exerciseResult("pr", pose),
			exerciseBatch("a", conclude, unrelated), exerciseResult("ur", unrelated, true), exerciseResult("ar", conclude),
			exerciseBatch("lp", livePose), exerciseResult("lpr", livePose),
			exerciseBatch("lc", liveConclude),
		], { executions: new Map([["new-close", { isError: false }]]), inFlight: true, streamingIds: new Set(["lc"]) });
		assert.deepEqual(all.map(part => [part.state, part.reveal]), [
			["output-available", "Saved commitment."], ["output-available", "Current commitment."],
		]);
	});


	it("indexes physical positions even when assistants share an immutable call object", () => {
		const pose1 = exerciseCall("pose-1", "First exercise", "Commitment one.");
		const pose2 = exerciseCall("pose-2", "Second exercise", "Commitment two.");
		const call = Object.freeze(conclusionCall("call_0", "Recorded verdict."));
		const all = conclusionParts([
			exerciseBatch("p1", pose1), exerciseResult("r1", pose1),
			exerciseBatch("a1", call), exerciseResult("a1r", call),
			exerciseBatch("p2", pose2), exerciseResult("r2", pose2),
			exerciseBatch("a2", call), exerciseResult("a2r", call),
		]);
		assert.deepEqual(all.map(part => part.reveal), ["Commitment one.", "Commitment two."]);
	});


	it("shows a confirmed legacy call's own fallback, but not one with no acknowledged outcome", () => {
		const proven = conclusionCall("call_0", "Confirmed verdict.", { solutionReveal: "Historical fallback." });
		const unproven = conclusionCall("call_0", "Unconfirmed verdict.", { solutionReveal: "Not released." });
		const all = conclusionParts([
			exerciseBatch("a1", proven), exerciseResult("a1r", proven), exerciseBatch("a2", unproven),
		]);
		assert.deepEqual(all.map(part => part.state), ["output-available", "input-available"]);
		assert.match(renderToStaticMarkup(<ConcludeCard part={all[0]!} />), /Historical fallback\./);
		assert.doesNotMatch(renderToStaticMarkup(<ConcludeCard part={all[1]!} />), /Not released|Model solution/);
	});


	it("uses the saved plugin pose contract, not its raw call arguments, in legacy readback", () => {
		const first = { ...exerciseCall("call_0", "Raw untrusted pose", "Uncommitted argument."), name: "fixture_exercise" };
		const second = { ...first };
		const end1 = conclusionCall("call_0", "First plugin verdict.");
		const end2 = conclusionCall("call_0", "Second plugin verdict.");
		const saved = (id: string, call: PracticeCall, modelSolution: string): LhMessage => ({
			...exerciseResult(id, call), details: { pluginProblem: {
				protocolVersion: 1, problemId: id, pluginId: "fixture", typeId: "exercise", label: "Fixture exercise", contractVersion: 1,
				input: { statement: "Confirmed pose " + id, mode: "composition", modelSolution, payload: "fixture" },
				problemSchema: Type.String(), submissionSchema: Type.String(),
				requiresSubmissionRefinement: false, requiresProcessing: false,
			} },
		} as LhMessage);
		const all = conclusionParts([
			exerciseBatch("p1", first), saved("r1", first, "Approved first solution."),
			exerciseBatch("a1", end1), exerciseResult("a1r", end1),
			exerciseBatch("p2", second), saved("r2", second, "Approved second solution."),
			exerciseBatch("a2", end2), exerciseResult("a2r", end2),
		]);
		assert.deepEqual(all.map(part => part.reveal), ["Approved first solution.", "Approved second solution."]);
	});
});

it("a mounted conclusion retains text across parent updates but uses the latest verdict and permitted reveal", async () => {
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const { LanguageProvider, useChangeLanguage } = await import("../components/ui-language.tsx");
	function LocaleControl() {
		const set = useChangeLanguage();
		return <button id="conclude-change-language" onClick={() => set("zh")}>Switch language</button>;
	}
	const initial = part({ type: "tool-conclude", state: "output-available",
		input: { outcome: "solved", verdict: "Saved verdict", solutionReveal: "Old math $x+1$." },
	});
	const view = (current: ArtifactPartProps["part"], parentTick: number) => <LanguageProvider initial="en">
		<LocaleControl /><div data-fixture-turn={parentTick}><ConcludeCard part={current} /></div>
	</LanguageProvider>;
	const f = await mountPluginChrome({ activate() {} }, view(initial, 0));
	try {
		const card = () => f.document.querySelector('[data-testid="conclude-card"]')!;
		const html = card().outerHTML;
		assert.match(card().textContent ?? "", /Saved verdict/);
		assert.match(card().textContent ?? "", /Old math/);
		await f.render(view({ ...initial, input: { ...initial.input as object } }, 1));
		assert.equal(card().outerHTML, html);
		await f.click(f.document.querySelector<HTMLButtonElement>("#conclude-change-language")!);
		assert.equal(f.document.documentElement.lang, "zh-CN");
		await f.render(view({ ...initial, reveal: "Current math $y+2$.", input: {
			outcome: "solved", verdict: "Current verdict", solutionReveal: "Superseded legacy",
		} }, 2));
		assert.match(card().textContent ?? "", /Current verdict/);
		assert.match(card().textContent ?? "", /Current math/);
		assert.doesNotMatch(card().textContent ?? "", /Saved verdict|Old math|Superseded legacy/);
		assert.ok(card().querySelector(".katex"));
		await f.render(view({ ...initial, reveal: "Hidden commitment", input: { outcome: "dismissed", verdict: "Hidden verdict" } }, 3));
		assert.doesNotMatch(card().textContent ?? "", /Hidden commitment|Hidden verdict|Current verdict/);
	} finally { await f.close(); }
});
