import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { SESSION_FIND_OBSERVER_OPTIONS, shouldRefreshSessionFind } from "../components/session-find.tsx";
import { sessionFindRanges } from "../components/session-find-dom.ts";
import { Shimmer } from "../components/ai-elements/shimmer.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	Node: dom.window.Node,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	SVGElement: dom.window.SVGElement,
	Text: dom.window.Text,
	MutationEvent: undefined,
	IS_REACT_ACT_ENVIRONMENT: true,
});

function makeRecord(overrides: {
	type: MutationRecordType;
	target: Node;
	attributeName?: string | null;
	addedNodes?: Node[];
	removedNodes?: Node[];
}): MutationRecord {
	const toNodeList = (nodes: Node[] = []): NodeList =>
		nodes as unknown as NodeList;
	return {
		type: overrides.type,
		target: overrides.target,
		attributeName: overrides.attributeName ?? null,
		attributeNamespace: null,
		oldValue: null,
		previousSibling: null,
		nextSibling: null,
		addedNodes: toNodeList(overrides.addedNodes),
		removedNodes: toNodeList(overrides.removedNodes),
	};
}

function mockMatchMedia(initialMatches: boolean) {
	let matches = initialMatches;
	const listeners = new Set<() => void>();
	const mql = {
		media: "(prefers-reduced-motion: reduce)",
		get matches() {
			return matches;
		},
		onchange: null,
		addEventListener(type: string, listener: () => void) {
			if (type === "change") listeners.add(listener);
		},
		removeEventListener(type: string, listener: () => void) {
			if (type === "change") listeners.delete(listener);
		},
		addListener(listener: () => void) {
			listeners.add(listener);
		},
		removeListener(listener: () => void) {
			listeners.delete(listener);
		},
		dispatchEvent() {
			return true;
		},
	};
	const prev = (dom.window as unknown as Record<string, unknown>).matchMedia;
	(dom.window as unknown as Record<string, unknown>).matchMedia = () => mql;
	return {
		setMatches(next: boolean) {
			matches = next;
			for (const listener of [...listeners]) listener();
		},
		restore() {
			(dom.window as unknown as Record<string, unknown>).matchMedia = prev;
		},
	};
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let restoreMedia: (() => void) | undefined;

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
	}
	host?.remove();
	root = undefined;
	host = undefined;
	restoreMedia?.();
	restoreMedia = undefined;
	document.body.innerHTML = "";
});

describe("shouldRefreshSessionFind", () => {
	function mountScope() {
		document.body.innerHTML = `
			<div id="scope" data-session-find-root="">
				<p id="transcript">Hello <span id="inline">world</span></p>
				<div id="beam" aria-hidden="true" data-lh-decorative-fx="">
					<div id="beam-track"><span id="beam-dot"></span></div>
				</div>
				<div id="pop" aria-hidden="true" data-lh-decorative-fx=""></div>
			</div>
		`;
		return {
			scope: document.getElementById("scope")!,
			transcript: document.getElementById("transcript")!,
			inline: document.getElementById("inline")!,
			beam: document.getElementById("beam")!,
			beamDot: document.getElementById("beam-dot")!,
			pop: document.getElementById("pop")!,
		};
	}

	it("returns false for style and class mutations inside [data-lh-decorative-fx]", () => {
		const { scope, beamDot, beam } = mountScope();
		const records = [
			makeRecord({ type: "attributes", target: beamDot, attributeName: "style" }),
			makeRecord({ type: "attributes", target: beam, attributeName: "class" }),
		];
		assert.equal(shouldRefreshSessionFind(records, scope), false);
	});

	it("returns false for childList mutations strictly inside [data-lh-decorative-fx]", () => {
		const { scope, pop } = mountScope();
		const mounted = document.createElement("span");
		mounted.textContent = "+1";
		pop.appendChild(mounted);
		const removed = document.createElement("span");
		removed.textContent = "old";

		const records = [
			makeRecord({ type: "childList", target: pop, addedNodes: [mounted] }),
			makeRecord({ type: "childList", target: pop, removedNodes: [removed] }),
		];
		assert.equal(shouldRefreshSessionFind(records, scope), false);
	});

	it("returns false for characterData mutations strictly inside [data-lh-decorative-fx]", () => {
		const { scope, pop } = mountScope();
		const text = document.createTextNode("+1");
		pop.appendChild(text);
		const records = [makeRecord({ type: "characterData", target: text })];
		assert.equal(shouldRefreshSessionFind(records, scope), false);
	});

	it("returns true for normal transcript text, hidden, aria-expanded, and style mutations", () => {
		const { scope, transcript, inline } = mountScope();
		const text = inline.firstChild!;
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "characterData", target: text })], scope),
			true,
		);
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "attributes", target: transcript, attributeName: "hidden" })], scope),
			true,
		);
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "attributes", target: transcript, attributeName: "aria-expanded" })], scope),
			true,
		);
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "attributes", target: inline, attributeName: "style" })], scope),
			true,
		);
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "childList", target: transcript, addedNodes: [document.createElement("b")] })], scope),
			true,
		);
	});

	it("returns true for mixed batches containing decorative and real transcript mutations", () => {
		const { scope, beamDot, transcript } = mountScope();
		const records = [
			makeRecord({ type: "attributes", target: beamDot, attributeName: "style" }),
			makeRecord({ type: "attributes", target: transcript, attributeName: "hidden" }),
		];
		assert.equal(shouldRefreshSessionFind(records, scope), true);
	});

	it("returns true when scope itself is mutated", () => {
		const { scope } = mountScope();
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "attributes", target: scope, attributeName: "class" })], scope),
			true,
		);
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "childList", target: scope, addedNodes: [document.createElement("div")] })], scope),
			true,
		);
	});

	it("returns true when toggling data-lh-decorative-fx itself or inserting/removing a decorative root", () => {
		const { scope, beam, pop } = mountScope();
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "attributes", target: beam, attributeName: "data-lh-decorative-fx" })], scope),
			true,
		);
		const nestedRoot = document.createElement("div");
		nestedRoot.setAttribute("data-lh-decorative-fx", "");
		pop.appendChild(nestedRoot);
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "childList", target: pop, addedNodes: [nestedRoot] })], scope),
			true,
		);
		const removedRoot = document.createElement("div");
		removedRoot.setAttribute("data-lh-decorative-fx", "");
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "childList", target: pop, removedNodes: [removedRoot] })], scope),
			true,
		);
	});

	it("returns true when a [data-lh-decorative-fx] ancestor sits outside scope", () => {
		document.body.innerHTML = `
			<div data-lh-decorative-fx="">
				<div id="inner-scope">
					<p id="p">real text</p>
				</div>
			</div>
		`;
		const scope = document.getElementById("inner-scope")!;
		const p = document.getElementById("p")!;
		assert.equal(
			shouldRefreshSessionFind([makeRecord({ type: "attributes", target: p, attributeName: "style" })], scope),
			true,
		);
	});

	it("observes data-lh-decorative-fx in attributeFilter and triggers refresh when toggled alongside style/hidden", () => {
		assert.ok(SESSION_FIND_OBSERVER_OPTIONS.attributeFilter?.includes("data-lh-decorative-fx"));
		const { scope, beam } = mountScope();
		const records = [
			makeRecord({ type: "attributes", target: beam, attributeName: "data-lh-decorative-fx" }),
			makeRecord({ type: "attributes", target: beam, attributeName: "hidden" }),
		];
		assert.equal(shouldRefreshSessionFind(records, scope), true);
	});

	it("excludes [data-lh-decorative-fx] text (e.g. ReactionPop) from sessionFindRanges indexing", () => {
		document.body.innerHTML = `
			<div data-session-find-root="">
				<p>real answer 漂亮 +1</p>
				<div aria-hidden="true" data-lh-decorative-fx="">
					<span>✓ 漂亮</span>
					<span>+1</span>
				</div>
			</div>
		`;
		const scope = document.body as unknown as HTMLElement;
		const ranges = sessionFindRanges(scope, "漂亮");
		assert.equal(ranges.length, 1);
		assert.ok(ranges[0]!.toString().includes("漂亮"));
		assert.equal(sessionFindRanges(scope, "✓").length, 0);
	});

	it("excludes a nested [data-session-find-root] inside [data-lh-decorative-fx]", () => {
		document.body.innerHTML = `
			<div aria-hidden="true" data-lh-decorative-fx="">
				<div data-session-find-root=""><p>decorative secret</p></div>
			</div>
			<div data-session-find-root=""><p>visible answer</p></div>
		`;
		const scope = document.body as unknown as HTMLElement;
		assert.equal(sessionFindRanges(scope, "decorative").length, 0);
		assert.equal(sessionFindRanges(scope, "visible").length, 1);
	});
});

describe("Shimmer reduced-motion path", () => {
	it("is SSR-safe and renders without throwing under reduced-motion matchMedia", () => {
		const media = mockMatchMedia(true);
		restoreMedia = media.restore;
		const html = renderToStaticMarkup(<Shimmer className="custom">Thinking…</Shimmer>);
		assert.ok(html.includes("Thinking…"));
		assert.ok(html.includes("custom"));
	});

	it("renders plain static markup with zero backgroundPosition/backgroundImage animation when prefers-reduced-motion: reduce", async () => {
		const media = mockMatchMedia(true);
		restoreMedia = media.restore;

		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				<Shimmer as="span" className="text-sm">
					Thinking…
				</Shimmer>,
			);
		});

		const el = host.firstElementChild as HTMLElement | null;
		assert.ok(el);
		assert.equal(el.tagName.toLowerCase(), "span");
		assert.equal(el.textContent, "Thinking…");
		assert.equal(el.className, "relative inline-block text-muted-foreground text-sm");
		assert.equal(el.getAttribute("style"), null);
	});

	it("renders animated shimmer when motion is allowed and switches to static on reduced-motion change", async () => {
		const media = mockMatchMedia(false);
		restoreMedia = media.restore;

		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(<Shimmer className="text-sm">Thinking…</Shimmer>);
		});

		const animated = host.firstElementChild as HTMLElement | null;
		assert.ok(animated);
		assert.equal(animated.tagName.toLowerCase(), "p");
		const animatedStyle = animated.getAttribute("style") ?? "";
		assert.ok(animatedStyle.includes("--spread"));
		assert.ok(animatedStyle.includes("background-image"));
		assert.ok(animatedStyle.includes("background-position"));

		await act(async () => {
			media.setMatches(true);
		});

		const staticEl = host.firstElementChild as HTMLElement | null;
		assert.ok(staticEl);
		assert.equal(staticEl.className, "relative inline-block text-muted-foreground text-sm");
		assert.equal(staticEl.getAttribute("style"), null);
	});
});
