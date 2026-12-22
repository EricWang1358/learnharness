import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

// Bootstrap DOM before importing Popper-backed tooltip modules.
const bootstrap = parseHTML("<html><body></body></html>");
const bootstrapSaved = new Map(["window", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.document });

const { TOOLTIP_DELAY_MS } = await import("../components/ui/tooltip.tsx");
const { LanguageProvider } = await import("../components/ui-language.tsx");
const { ActivitySection } = await import("../components/activity-dock.tsx");
const { Conversation, ConversationDownload, ConversationScrollButton } = await import("../components/ai-elements/conversation.tsx");
const { MessageAction, MessageBranch, MessageBranchContent, MessageBranchNext, MessageBranchPrevious } = await import("../components/ai-elements/message.tsx");
const { DemoOutputCard, DemoErrorChip } = await import("../components/artifacts/demo-card.tsx");
const { ImagePresentation } = await import("../components/artifacts/image-card.tsx");
const { VisualOutputCard } = await import("../components/artifacts/visual-card.tsx");
const { CitationChip } = await import("../components/citation-chip.tsx");
const { Composer } = await import("../components/composer.tsx");
const { ConfidenceControl } = await import("../components/confidence-rail.tsx");
const { DictationClock, DictationStatus } = await import("../components/dictation.tsx");
const { MalformedQuestion } = await import("../components/malformed-question.tsx");
const { MarkdownCopy } = await import("../components/markdown-copy.tsx");
const { ReadingThinkingField } = await import("../components/reading-thinking.tsx");
const { SelectionToolbarButtons } = await import("../components/selection-toolbar.tsx");
const { SideThreadBody } = await import("../components/side-thread.tsx");
const { SessionMermaidContext } = await import("../components/session-overlay.tsx");

for (const [key, descriptor] of bootstrapSaved) {
	if (descriptor) Object.defineProperty(globalThis, key, descriptor);
	else Reflect.deleteProperty(globalThis, key);
}

const parseDoc = (node: React.ReactElement) =>
	parseHTML(`<!doctype html><html><body>${renderToStaticMarkup(node)}</body></html>`).document;

async function withDom(run: (f: {
	render: (node: React.ReactElement) => Promise<void>;
	focus: (el: HTMLElement) => Promise<void>;
	pointer: (el: Element, type: string) => Promise<void>;
	advance: (ms: number) => Promise<void>;
}) => Promise<void>) {
	const dom = parseHTML("<!doctype html><html><head></head><body><div id='root'></div></body></html>");
	const globals = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		SVGElement: dom.window.SVGElement,
		ShadowRoot: dom.window.ShadowRoot,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModal = installModalDom(dom);
	const proto = dom.window.HTMLElement.prototype;
	const rectDesc = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
	Object.defineProperty(proto, "getBoundingClientRect", {
		configurable: true,
		value() {
			return { left: 100, top: 100, right: 180, bottom: 124, width: 80, height: 24, x: 100, y: 100, toJSON() {} };
		},
	});
	const style = (element: HTMLElement) => ({
		display: "block", visibility: "visible", position: "static", direction: "ltr", width: "80px", height: "24px",
		overflow: "visible", overflowX: "visible", overflowY: "visible", transform: "none", perspective: "none", filter: "none",
		backdropFilter: "none", contain: "none", willChange: "auto", boxSizing: "border-box", animationName: "none",
		paddingLeft: "0px", paddingRight: "0px", marginLeft: "0px", marginRight: "0px", borderLeftWidth: "0px", borderRightWidth: "0px",
		getPropertyValue: (key: string) => element.style.getPropertyValue(key),
	});
	const extra = {
		getComputedStyle: style,
		requestAnimationFrame: () => 0,
		cancelAnimationFrame: () => {},
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	};
	const savedExtra = new Map(Object.keys(extra).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, extra);
	Object.assign(dom.window, { getComputedStyle: style });
	mock.timers.enable({ apis: ["setTimeout"] });
	const root = createRoot(document.querySelector("#root")!);
	try {
		await run({
			render: async (node) => { await act(async () => { root.render(node); }); },
			focus: async (el) => { await act(async () => { el.focus(); }); },
			pointer: async (el, type) => {
				await act(async () => {
					const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
					Object.assign(event, { pointerType: "mouse", relatedTarget: document.body, clientX: 140, clientY: 112 });
					el.dispatchEvent(event);
				});
			},
			advance: async (ms) => { await act(async () => { mock.timers.tick(ms); }); },
		});
	} finally {
		await act(async () => { root.unmount(); mock.timers.tick(0); });
		mock.timers.reset();
		if (rectDesc) Object.defineProperty(proto, "getBoundingClientRect", rectDesc);
		else Reflect.deleteProperty(proto, "getBoundingClientRect");
		for (const [key, descriptor] of savedExtra) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
		restoreModal();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

describe("chat action hint migration — SSR markup & preserved semantics", () => {
	it("ActivitySection migrates abort button off native title while preserving truncation & summary titles", () => {
		const doc = parseDoc(
			<ActivitySection
				feed={{
					jobs: [{
						id: "job-1", chatId: "chat-1", toolCallId: "t1", title: "Orbit", kind: "demo",
						status: "running", activity: "building sandbox…", createdAt: "2026-12-22T00:00:00Z",
						updatedAt: "2026-12-22T00:00:00Z", contextLimit: null, costUsd: null,
					}],
					extractions: [],
				}}
			/>,
		);
		const abort = doc.querySelector('[data-testid="activity-abort"]')!;
		assert.equal(abort.getAttribute("title"), null);
		assert.equal(abort.getAttribute("data-slot"), "tooltip-trigger");
		assert.ok(abort.getAttribute("aria-label")?.includes("Orbit"));
		assert.ok(doc.querySelector('[data-testid="activity-total-cost"]')?.getAttribute("title"));
		assert.ok(doc.querySelector('[title="building sandbox…"]'));
	});

	it("ConversationDownload and MessageAction / Branch controls use Hint without native title", () => {
		const doc = parseDoc(
			<div>
				<Conversation>
					<ConversationDownload messages={[]} />
					<ConversationScrollButton />
				</Conversation>
				<MessageAction tooltip="Copy message" data-testid="msg-act"><span>Icon</span></MessageAction>
				<MessageBranch>
					<MessageBranchContent>
						<div key="a">A</div>
						<div key="b">B</div>
					</MessageBranchContent>
					<MessageBranchPrevious />
					<MessageBranchNext />
				</MessageBranch>
			</div>,
		);
		const dl = doc.querySelector('button[aria-label="Download conversation"]')!;
		assert.equal(dl.getAttribute("data-slot"), "tooltip-trigger");
		assert.equal(dl.getAttribute("title"), null);
		const actBtn = doc.querySelector('[data-testid="msg-act"]')!;
		assert.equal(actBtn.getAttribute("data-slot"), "tooltip-trigger");
		assert.equal(actBtn.getAttribute("title"), null);
		assert.equal(doc.querySelector('button[aria-label="Previous branch"]')?.getAttribute("data-slot"), "tooltip-trigger");
		assert.equal(doc.querySelector('button[aria-label="Next branch"]')?.getAttribute("data-slot"), "tooltip-trigger");
	});

	it("Artifact cards migrate download & fullscreen buttons while keeping iframe and error truncation titles", () => {
		const overlay = { openFigure() {}, openMermaid() {}, openChart() {}, openImage() {} };
		const doc = parseDoc(
			<SessionMermaidContext.Provider value={overlay as never}>
				<DemoOutputCard output={{ title: "Wave demo", html: "<body><p>Hi</p></body>" }} />
				<DemoErrorChip title="Wave demo" message="ReferenceError: x is not defined" />
				<ImagePresentation image={{ data: "AA==", mimeType: "image/png", width: 10, height: 10, path: "a/b.png", caption: "Pic" }} />
				<VisualOutputCard output={{ svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>' }} />
			</SessionMermaidContext.Provider>,
		);
		for (const id of ["toggle-invert-demo-brightness", "demo-download", "image-download", "image-open", "toggle-invert-figure-brightness", "visual-download", "visual-open"]) {
			const el = doc.querySelector(`[data-testid="${id}"]`)!;
			assert.equal(el.getAttribute("title"), null, `${id} drops native title`);
			assert.equal(el.getAttribute("data-slot"), "tooltip-trigger", `${id} uses Hint trigger`);
			assert.ok(el.getAttribute("aria-label"), `${id} keeps aria-label`);
		}
		assert.equal(doc.querySelector('[data-testid="demo-iframe"]')?.getAttribute("title"), "Wave demo");
		assert.equal(doc.querySelector('[data-testid="demo-error-chip"] [title]')?.getAttribute("title"), "ReferenceError: x is not defined");
	});

	it("Composer, CitationChip, ConfidenceControl, Dictation, MalformedQuestion, MarkdownCopy, ReadingThinking, SelectionToolbar, and SideThread use Hint", () => {
		const citation = { version: 1 as const, chatId: "c1", messageId: "m1", text: "Exact excerpt", start: 0, end: 13, prefix: "", suffix: "" };
		const doc = parseDoc(
			<LanguageProvider initial="en">
				<Composer busy={false} value="" onChange={() => {}} onSend={() => {}} onStop={() => {}} canSend={true} allowAttachments={false} />
				<Composer busy={true} value="" onChange={() => {}} onSend={() => {}} onStop={() => {}} canSend={false} allowAttachments={false} />
				<CitationChip citation={citation} variant="composer" />
				<ConfidenceControl label="Confidence" title="Adjust with ←/→." value={50} onChange={() => {}} />
				<DictationClock clock={{ started: 0, limit: 60, countdown: false }} />
				<DictationStatus phase="recording" clock={{ started: 0, limit: 60, countdown: false }} onCancel={() => {}} cancelId="c" />
				<MalformedQuestion onRetry={() => {}} />
				<MarkdownCopy toolbar label="Copy Markdown" getText={() => "x"} />
				<MarkdownCopy turn label="Copy this reply or question with its answer and feedback" getText={() => "x"} />
				<ReadingThinkingField value="" revision={0} onChange={() => {}} claim={false} dictation={{ phase: "idle", active: false, blocked: false, error: null, levelRef: { current: 0 }, toggle() {}, stop() {}, finish: async () => {}, cancel() {}, clearError() {}, toggleFor() {}, finishFor: async () => {} } as never} />
				<SelectionToolbarButtons buttons={[{ action: { key: "core/ask", name: "Ask", ariaLabel: "Ask a side question about this selection", icon: undefined, availability: () => null, invoke: () => true } as never, disabledLabel: null, busy: false }]} onInvoke={() => {}} />
				<SideThreadBody
					state={{ threadId: "s", segmentId: "seg", messages: [], answering: false, streamText: "", mode: "popover", anchor: { kind: "composer" } }}
					dictation={{ phase: "idle", active: false, blocked: false, error: null, toggle() {}, finish: async () => {} }}
					onAsk={async () => true} onStop={() => {}} onExpand={() => {}} onFloat={() => {}} onClose={() => {}}
				/>
			</LanguageProvider>,
		);
		for (const el of [
			doc.querySelector('button[aria-label="Send"]'),
			doc.querySelector('button[aria-label="Stop"]'),
			doc.querySelector('button[aria-label="Add comment to citation"]'),
			doc.querySelector('[data-testid="confidence-slider"]'),
			doc.querySelector('[data-testid="c"]'),
			doc.querySelector('[data-testid="retry-malformed-question"]'),
			doc.querySelector('[data-testid="copy-selection-markdown"]'),
			doc.querySelector('[data-testid="copy-lesson-turn"]'),
			doc.querySelector('[data-testid="reading-dictation-toggle"]'),
			doc.querySelector('button[aria-label="Ask a side question about this selection"]'),
			doc.querySelector('button[aria-label="Dock side conversation"]'),
			doc.querySelector('button[aria-label="Close side conversation"]'),
			doc.querySelector('[data-testid="side-dictation-toggle"]'),
			doc.querySelector('button[aria-label="Send side question"]'),
		]) {
			assert.ok(el, "expected control to render");
			assert.equal(el!.getAttribute("title"), null, `native title removed on ${el!.outerHTML.slice(0, 80)}`);
			assert.equal(el!.getAttribute("data-slot"), "tooltip-trigger", `Hint trigger attached on ${el!.outerHTML.slice(0, 80)}`);
		}
		// Non-action metadata titles stay intact.
		assert.equal(doc.querySelector('[data-testid="citation-chip"] button')?.getAttribute("title"), "Exact excerpt");
		assert.ok(doc.querySelector('[data-testid="dictation-clock"]')?.getAttribute("title"));
	});
});

describe("chat action hint migration — live focus and hover tooltip behavior", () => {
	it("shows styled tooltip on focus immediately and after 500ms hover on migrated controls", async () => {
		await withDom(async (f) => {
			await f.render(
				<LanguageProvider initial="en">
					<div>
						<MalformedQuestion onRetry={() => {}} />
						<ImagePresentation image={{ data: "AA==", mimeType: "image/png", width: 10, height: 10, path: "a/b.png", caption: "Pic" }} />
					</div>
				</LanguageProvider>,
			);
			const retry = document.querySelector<HTMLElement>('[data-testid="retry-malformed-question"]')!;
			await f.focus(retry);
			const tip = document.querySelector('[role="tooltip"][data-slot="tooltip-content"]')!;
			assert.ok(tip, "tooltip opens immediately on keyboard focus");
			assert.ok(tip.textContent?.includes("Retry question"));
			assert.equal(retry.getAttribute("aria-describedby"), tip.id);
			await f.pointer(retry, "pointerout");
			assert.equal(document.querySelector('[role="tooltip"]'), null);

			const dl = document.querySelector<HTMLElement>('[data-testid="image-download"]')!;
			await f.pointer(dl, "pointermove");
			await f.advance(TOOLTIP_DELAY_MS - 1);
			assert.equal(document.querySelector('[role="tooltip"]'), null);
			await f.advance(1);
			const hoverTip = document.querySelector('[role="tooltip"][data-slot="tooltip-content"]')!;
			assert.ok(hoverTip.textContent?.includes("Download image"));
			await f.pointer(dl, "pointerout");
			assert.equal(document.querySelector('[role="tooltip"]'), null);
		});
	});

	it("opens tooltip on artifact invert Toggle focus and still toggles aria-checked", async () => {
		await withDom(async (f) => {
			await f.render(
				<LanguageProvider initial="en">
					<VisualOutputCard output={{ svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>' }} />
				</LanguageProvider>,
			);
			const toggle = document.querySelector<HTMLElement>('[data-testid="toggle-invert-figure-brightness"]')!;
			assert.equal(toggle.getAttribute("aria-checked"), "false");
			await f.focus(toggle);
			const tip = document.querySelector('[role="tooltip"][data-slot="tooltip-content"]')!;
			assert.ok(tip, "Hint opens on Toggle keyboard focus");
			assert.ok(tip.textContent?.includes("Invert colors"));
			await act(async () => { toggle.click(); });
			assert.equal(toggle.getAttribute("aria-checked"), "true");
			assert.equal(document.querySelector('[role="tooltip"]'), null, "click dismisses tooltip");
		});
	});
});
