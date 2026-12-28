import React, { act } from "react";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_THEME, type AppearanceSettings, type DisclosureKind, type QuestionAnswerData } from "../src/core/index.ts";
import { AppearanceProvider, useAppearance } from "../components/settings/appearance.tsx";
import { applyExpandByDefault, toggleAllDisclosures } from "../components/disclosure-store.ts";
import { ThinkingBlock } from "../components/thinking-block.tsx";
import { AnsweredCard } from "../components/answered-card.tsx";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "../components/ai-elements/reasoning.tsx";

(globalThis as Record<string, unknown>).React = React;
const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true, fetch: async () => Response.json({ themes: [DEFAULT_THEME] }),
	getComputedStyle: () => ({ animationName: "none", getPropertyValue: () => "" }),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout,
});

type ExpandByDefault = AppearanceSettings["expandByDefault"];

const quizAnswer = (explanation: string) => ({
	kind: "quiz", questionText: "Which planet is closest to the Sun?",
	options: [{ index: 0, label: "Mercury" }, { index: 1, label: "Venus" }],
	answers: [{ index: 0, label: "Mercury", value: "Mercury" }],
	correct: true, explanation, dontKnow: false, answeredAt: "2026-11-16T00:00:00.000Z",
}) as QuestionAnswerData;

function ssr(expandByDefault: ExpandByDefault, node: React.ReactNode) {
	return renderToStaticMarkup(
		<AppearanceProvider initialAppearance={expandByDefault && { expandByDefault }} initialTheme={DEFAULT_THEME}>{node}</AppearanceProvider>,
	);
}

function assertThinkingChevron(html: string, open: boolean) {
	const { document } = parseHTML(html);
	const arrow = document.querySelector("button svg.lucide-chevron-down");
	assert.ok(arrow);
	assert.ok(arrow.classList.contains("transition-transform"), "the existing normal-motion transition remains");
	assert.ok(arrow.classList.contains("motion-reduce:transition-none"));
	assert.ok(arrow.classList.contains(open ? "rotate-180" : "rotate-0"));
}

let live!: ReturnType<typeof useAppearance>;
function Probe() {
	live = useAppearance();
	return null;
}

async function mount(expandByDefault: ExpandByDefault, node: React.ReactNode) {
	for (const kind of ["userThinking", "why", "agentThinking"] as const) applyExpandByDefault(kind, false);
	const { createRoot } = await import("react-dom/client");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const render = (next: React.ReactNode) => act(async () => root.render(
		<AppearanceProvider initialAppearance={{ expandByDefault }} initialTheme={DEFAULT_THEME}><Probe />{next}</AppearanceProvider>,
	));
	await render(node);
	return {
		host,
		render,
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

const keyboardToggle = (kind: DisclosureKind) =>
	act(async () => toggleAllDisclosures(kind, live.appearance.expandByDefault[kind]));

const setExpandByDefault = (expandByDefault: ExpandByDefault) =>
	act(async () => live.onAppearanceChange({ expandByDefault }));

describe("blocks start at their Start expanded setting", () => {
	it("your thinking: one rule for transcript and in-card rows; factory expanded", () => {
		for (const [setting, open] of [[undefined, true], [{ userThinking: true }, true], [{ userThinking: false }, false]] as const) {
			for (const inCard of [false, true]) {
				const html = ssr(setting, <ThinkingBlock text="my thought" inCard={inCard} />);
				assert.ok(html.includes(`aria-expanded="${open}"`), `${JSON.stringify(setting)} inCard=${inCard}`);
				assert.equal(html.includes("my thought"), open);
				assertThinkingChevron(html, open);
			}
		}
	});

	it("Why: factory collapsed, open when the setting says so", () => {
		for (const [setting, open] of [[undefined, false], [{ why: false }, false], [{ why: true }, true]] as const) {
			const html = ssr(setting, <AnsweredCard answer={quizAnswer("Mercury orbits innermost.")} />);
			assert.equal(html.includes("Mercury orbits innermost."), open, JSON.stringify(setting));
			assert.equal(html.includes("Hide why"), open);
		}
	});

	it("agent thinking: factory collapsed, open when the setting says so", () => {
		for (const [setting, open] of [[undefined, false], [{ agentThinking: false }, false], [{ agentThinking: true }, true]] as const) {
			const html = ssr(setting, <Reasoning><ReasoningTrigger /><ReasoningContent>The agent weighs it.</ReasoningContent></Reasoning>);
			assert.ok(html.includes(`aria-expanded="${open}"`), JSON.stringify(setting));
			assert.equal(html.includes("The agent weighs it."), open);
			assertThinkingChevron(html, open);
		}
	});
});

describe("keyboard toggles and setting changes", () => {
	it("a toggle sets every row for this page load; a setting change takes over again", async () => {
		const rows = (count: number) => Array.from({ length: count }, (_, i) => (
			<ThinkingBlock key={i} testId={`t${i}`} text={`thought ${i}`} inCard={i % 2 === 1} />
		));
		const view = await mount({ userThinking: false }, rows(2));
		const open = () => [...view.host.querySelectorAll('[data-testid$="-trigger"]')].map((b) => b.getAttribute("aria-expanded") === "true");
		const click = (i: number) => act(async () => view.host.querySelector<HTMLButtonElement>(`[data-testid="t${i}-trigger"]`)!.click());
		try {
			assert.deepEqual(open(), [false, false], "both placements start at the setting");
			await click(0);
			assert.deepEqual(open(), [true, false], "a click toggles one row");
			await keyboardToggle("userThinking");
			assert.deepEqual(open(), [true, true], "the first press flips from the setting");
			await view.render(rows(3));
			assert.deepEqual(open(), [true, true, true], "a late mount honors the keyboard set over the setting");
			assert.ok(ssr({ userThinking: false }, <ThinkingBlock text="late" />).includes('aria-expanded="true"'), "from its first render, before any effect");
			await click(1);
			assert.deepEqual(open(), [true, false, true], "a click still toggles one row after a keyboard set");
			await keyboardToggle("userThinking");
			assert.deepEqual(open(), [false, false, false], "the next press flips from the last keyboard set");
			await setExpandByDefault({ userThinking: true });
			assert.deepEqual(open(), [true, true, true], "a setting change applies to every mounted row");
			await view.render(rows(4));
			assert.deepEqual(open(), [true, true, true, true], "the setting change cleared the keyboard set for later mounts");
			await keyboardToggle("userThinking");
			assert.deepEqual(open(), [false, false, false, false], "the next press flips from the new setting");
			await setExpandByDefault({ userThinking: true, why: true });
			assert.deepEqual(open(), [false, false, false, false], "another kind's setting change leaves these rows alone");
		} finally {
			await view.unmount();
		}
	});

	it("Toggle all Why opens every card; each card's own Why button still works", async () => {
		const cards = (count: number) => Array.from({ length: count }, (_, i) => <AnsweredCard key={i} answer={quizAnswer(`Reason ${i}.`)} />);
		const view = await mount({ why: false }, cards(2));
		const shown = () => [...view.host.querySelectorAll('[data-testid="tucked-explanation"]')].map((card) => {
			const open = card.querySelector("button")?.getAttribute("aria-expanded");
			assert.ok(open === "true" || open === "false");
			const explanation = card.querySelector("button")?.nextElementSibling;
			if (open === "true") assert.ok(explanation?.textContent?.includes("Why: "));
			// During the closing transition the panel remains mounted but
			// must already be hidden from assistive technology and focus.
			else if (explanation) assert.ok(explanation.matches('[aria-hidden="true"][inert]'));
			return open === "true";
		});
		const click = (i: number) => act(async () => view.host.querySelectorAll<HTMLButtonElement>('[data-testid="tucked-explanation"] > button')[i]!.click());
		try {
			assert.deepEqual(shown(), [false, false]);
			await click(1);
			assert.deepEqual(shown(), [false, true]);
			await keyboardToggle("why");
			assert.deepEqual(shown(), [true, true]);
			await click(0);
			assert.deepEqual(shown(), [false, true]);
			await keyboardToggle("why");
			assert.deepEqual(shown(), [false, false]);
			await keyboardToggle("why");
			await view.render(cards(3));
			assert.deepEqual(shown(), [true, true, true], "a late card honors the keyboard set");
		} finally {
			await view.unmount();
		}
	});

	it("Toggle all agent thinking opens every block; each block's own trigger still works", async () => {
		const blocks = (count: number) => Array.from({ length: count }, (_, i) => (
			<Reasoning key={i}><ReasoningTrigger data-testid={`r${i}`} /><ReasoningContent>{`step ${i}`}</ReasoningContent></Reasoning>
		));
		const view = await mount({ agentThinking: false }, blocks(2));
		const open = () => [0, 1].map((i) => view.host.querySelector(`[data-testid="r${i}"]`)!.getAttribute("aria-expanded") === "true");
		try {
			assert.deepEqual(open(), [false, false]);
			await keyboardToggle("agentThinking");
			assert.deepEqual(open(), [true, true]);
			await act(async () => view.host.querySelector<HTMLButtonElement>('[data-testid="r0"]')!.click());
			assert.deepEqual(open(), [false, true]);
		} finally {
			await view.unmount();
		}
	});
});

describe("agent thinking after its stream ends", () => {
	it("a batched trace reveals only its prefix while prose is ready, then yields to real deltas without replay", async t => {
		const frames = new Map<number, FrameRequestCallback>();
		let next = 0;
		t.mock.method(globalThis, "requestAnimationFrame", (fn: FrameRequestCallback) => {
			frames.set(++next, fn);
			return next;
		});
		t.mock.method(globalThis, "cancelAnimationFrame", (id: number) => frames.delete(id));
		const block = (text: string, open = true, key = 1) => <React.StrictMode>
			<Reasoning key={key} open={open} arriving holdOpen>
				<ReasoningContent progressive data-testid="trace">{text}</ReasoningContent>
			</Reasoning>
			<p>Prose is ready</p>
		</React.StrictMode>;
		const text = "First trace. ".repeat(18) + "End of trace.";
		const view = await mount({ agentThinking: true }, block(""));
		const body = () => view.host.querySelector("[data-testid=trace]")?.textContent ?? "";
		try {
			await view.render(block(text));
			assert.ok(body().length > 0 && body().length < text.length && text.startsWith(body()));
			assert.ok(view.host.textContent?.includes("Prose is ready"));
			await view.render(block(text + " Delta."));
			assert.equal(body(), text + " Delta.");
			await view.render(block(text, true, 2));
			assert.ok(body().length > 0 && body().length < text.length);
			await view.render(block(text, false, 2));
			await view.render(block(text, true, 2));
			assert.equal(body(), text, "a manual reopen never animates again");
			await view.render(block(text, true, 3));
			await act(async () => {
				for (const [id, callback] of [...frames]) {
					frames.delete(id);
					callback(performance.now() + 600);
				}
			});
			assert.equal(body(), text);
		} finally {
			await view.unmount();
		}
	});

	const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 1300)));
	const streamed = async (agentThinking: boolean, open: "click" | "shortcut" = "click") => {
		const block = (isStreaming: boolean) => (
			<Reasoning isStreaming={isStreaming}><ReasoningTrigger data-testid="streamed" /><ReasoningContent>streamed</ReasoningContent></Reasoning>
		);
		const view = await mount({ agentThinking }, block(true));
		const trigger = () => view.host.querySelector<HTMLButtonElement>('[data-testid="streamed"]')!;
		if (trigger().getAttribute("aria-expanded") !== "true") {
			await (open === "click" ? act(async () => trigger().click()) : keyboardToggle("agentThinking"));
		}
		assert.equal(trigger().getAttribute("aria-expanded"), "true", "open while streaming");
		await view.render(block(false));
		await settled();
		const stayedOpen = trigger().getAttribute("aria-expanded") === "true";
		await view.unmount();
		return stayedOpen;
	};

	it("setting on: the block stays open", async () => {
		assert.equal(await streamed(true), true);
	});

	it("setting off: a block the learner opened still collapses", async () => {
		assert.equal(await streamed(false), false);
	});

	it("setting off: a block opened by Toggle all agent thinking stays open", async () => {
		assert.equal(await streamed(false, "shortcut"), true);
	});
});

it("a learner opening the settled disclosure does not enter the stream-end cleanup timer", async () => {
	const block = (isStreaming: boolean) => (
		<Reasoning isStreaming={isStreaming}>
			<ReasoningTrigger data-testid="late-open" />
			<ReasoningContent>Plain synthetic disclosure text</ReasoningContent>
		</Reasoning>
	);
	const view = await mount({ agentThinking: false }, block(true));
	const trigger = () => view.host.querySelector<HTMLButtonElement>('[data-testid="late-open"]')!;
	try {
		assert.equal(trigger().getAttribute("aria-expanded"), "false", "never opened during streaming");
		await view.render(block(false));
		assert.equal(trigger().getAttribute("aria-expanded"), "false", "arrived settled before interacting");
		assert.equal(trigger().disabled, false);
		await act(async () => trigger().click());
		assert.equal(trigger().getAttribute("aria-expanded"), "true", "the settled disclosure accepted the deliberate click");
		await act(() => new Promise(resolve => setTimeout(resolve, 1300)));
		assert.equal(trigger().getAttribute("aria-expanded"), "true", "old stream end should not close a later explicit read");

		await view.render(block(true));
		assert.equal(trigger().getAttribute("aria-expanded"), "true", "the same mounted row stays open while streaming again");
		await view.render(block(false));
		await act(() => new Promise(resolve => setTimeout(resolve, 1300)));
		assert.equal(trigger().getAttribute("aria-expanded"), "false", "a fresh streaming interval can still run the existing cleanup once");
	} finally { await view.unmount(); }
});

it("closing and reopening before the settled cleanup preserves the latest explicit open", async () => {
	const block = (holdOpen: boolean) => <Reasoning holdOpen={holdOpen} isStreaming={holdOpen}>
		<ReasoningTrigger data-testid="reopen" />
		<ReasoningContent>Plain synthetic disclosure text</ReasoningContent>
	</Reasoning>;
	const view = await mount({ agentThinking: false }, block(true));
	const trigger = () => view.host.querySelector<HTMLButtonElement>('[data-testid="reopen"]')!;
	try {
		assert.equal(trigger().getAttribute("aria-expanded"), "true");
		await view.render(block(false));
		await act(async () => trigger().click());
		assert.equal(trigger().getAttribute("aria-expanded"), "false");
		await act(async () => trigger().click());
		assert.equal(trigger().getAttribute("aria-expanded"), "true");
		await act(() => new Promise(resolve => setTimeout(resolve, 1300)));
		assert.equal(trigger().getAttribute("aria-expanded"), "true");
	} finally { await view.unmount(); }
});

it("controlled disclosure keeps its explicit change and cleanup callbacks", async () => {
	const changes: boolean[] = [];
	function Controlled({ streaming }: { streaming: boolean }) {
		const [open, toggle] = React.useState(false);
		return <Reasoning open={open} isStreaming={streaming} onOpenChange={value => {
			changes.push(value);
			toggle(value);
		}}>
			<ReasoningTrigger data-testid="controlled" />
			<ReasoningContent>Plain synthetic disclosure text</ReasoningContent>
		</Reasoning>;
	}
	const view = await mount({ agentThinking: false }, <Controlled streaming />);
	const trigger = () => view.host.querySelector<HTMLButtonElement>('[data-testid="controlled"]')!;
	try {
		await view.render(<Controlled streaming={false} />);
		await act(async () => trigger().click());
		assert.equal(trigger().getAttribute("aria-expanded"), "true");
		assert.deepEqual(changes, [true]);
		await act(() => new Promise(resolve => setTimeout(resolve, 1300)));
		assert.equal(trigger().getAttribute("aria-expanded"), "false");
		assert.deepEqual(changes, [true, false]);
	} finally { await view.unmount(); }
});
