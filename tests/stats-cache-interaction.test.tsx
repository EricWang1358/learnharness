import React, { act, useRef } from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { StatsBar } from "../components/stats-bar.tsx";
import { InteractionLayersProvider, useInteractionLayer } from "../components/interaction-layers.tsx";
import { SurfaceRegion, usePageSurfaceBoundary } from "../components/plugin-surfaces.tsx";
import { INTERACTION_LAYER_Z_BASE } from "../components/host-dialog.tsx";
import type { ModelCatalogResponse, SessionPricing, TurnUsage } from "../src/core/index.ts";

(globalThis as Record<string, unknown>).React = React;
const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });

function NewerView() {
	const ref = useRef<HTMLDivElement>(null);
	const layer = useInteractionLayer({ kind: "view", enabled: true, rootRef: ref });
	return <div ref={ref} data-testid="newer-view" style={{ zIndex: INTERACTION_LAYER_Z_BASE + layer.order }}>Newer session view</div>;
}

function SessionStatsFixture({ turns, view, pricing }: { turns: TurnUsage[]; view: boolean; pricing?: SessionPricing }) {
	const bodyRef = useRef<HTMLDivElement>(null);
	const target = usePageSurfaceBoundary({ active: true, viewKey: "fixture", bodyRef });
	return <div ref={bodyRef} data-testid="session-body">
		<div data-testid="native-body"><StatsBar chatId="fixture" turns={turns} pricing={pricing} contextTokens={42_000} portalHostRef={bodyRef} /></div>
		<SurfaceRegion target={target}>{view && <NewerView />}</SurfaceRegion>
	</div>;
}

test("cache hit rate appears only inside expanded session stats, follows the session log, and needs no pricing", async () => {
	const originalFetch = globalThis.fetch;
	const catalog: ModelCatalogResponse = { models: [], providers: [], defaults: null,
		slots: { strong: null, cheap: null, vision: null }, rolePins: {} as ModelCatalogResponse["rolePins"] };
	globalThis.fetch = async (input) => {
		if (input === "/api/models") return Response.json(catalog);
		if (input === "/api/settings") return Response.json({ settings: { models: {} } });
		if (input === "/api/chats/fixture?view=model") return Response.json({ id: "fixture", settings: {}, strong: {} });
		throw new Error(`unexpected fixture request ${String(input)}`);
	};
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const turn = (read: number | undefined, write: number | undefined = 0): TurnUsage => ({
		id: "turn", messageId: "message", at: "2026-10-30T00:00:00Z", model: "unknown:unpriced",
		steps: [{ inputTokens: 100, outputTokens: 100_000, cacheReadTokens: read,
			cacheWriteTokens: write, reasoningTokens: 90_000 }],
	});
	const render = (turns: TurnUsage[], view = false) => root.render(<InteractionLayersProvider><SessionStatsFixture turns={turns} view={view} /></InteractionLayersProvider>);
	const statsDetail = () => document.querySelector('[data-testid="stats-detail"]');
	const cacheRow = () => statsDetail()?.querySelector('[data-testid="stats-cache-hit-rate"]') ?? null;
	const summary = () => host.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!;
	try {
		await act(async () => render([turn(900)]));
		const collapsedSummary = summary().textContent;
		assert.equal(collapsedSummary, "42k·—");
		assert.equal(cacheRow(), null);
		assert(!host.textContent?.includes("Cache hit rate"), "no new chip in the collapsed bar");

		await act(async () => summary().click());
		const detail = statsDetail()!;
		assert.equal(cacheRow()?.textContent, "Cache hit rate90.0%");
		assert(detail.contains(cacheRow()));
		assert.equal(detail.parentElement, host.querySelector('[data-testid="session-body"]'), "portal stays in the session's local paint stratum");
		await act(async () => cacheRow()!.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(statsDetail(), detail, "pointerdown inside the portaled panel stays open");
		const labels = [...detail.querySelectorAll(".flex.justify-between > span:first-child")].map((el) => el.textContent);
		assert.deepEqual(labels.slice(0, 3), ["Context (last call)", "Total cost", "Cache hit rate"]);
		assert.equal(summary().textContent, collapsedSummary);

		// A view may open asynchronously with no outside pointerdown. It must
		// cover the stats portal as well as its originating native controls.
		await act(async () => render([turn(900)], true));
		assert.equal(statsDetail(), detail);
		assert(detail.hasAttribute("inert"));
		assert.equal(detail.getAttribute("aria-hidden"), "true");
		assert(summary().closest('[inert]'));
		const foreground = host.querySelector<HTMLElement>('[data-testid="newer-view"]')!;
		assert(Number(foreground.style.zIndex) > Number((detail as HTMLElement).style.zIndex));
		await act(async () => render([turn(900)]));
		assert.equal(statsDetail(), detail);
		assert(!detail.hasAttribute("inert"));
		assert(!detail.hasAttribute("aria-hidden"));

		await act(async () => render([turn(900), { ...turn(0), id: "second", messageId: "second" }]));
		assert.equal(cacheRow()?.textContent, "Cache hit rate81.8%", "session totals, not the last request or mean percentages");
		assert.equal(summary().textContent, collapsedSummary);

		for (const turns of [[], [turn(undefined, undefined)], [turn(0)], [turn(0, 900)]]) {
			await act(async () => render(turns));
			assert.equal(cacheRow(), null, "unknown, empty, all-zero and write-only records stay hidden even while expanded");
		}
		await act(async () => render([turn(900)]));
		assert.equal(cacheRow()?.textContent, "Cache hit rate90.0%");
		await act(async () => summary().click());
		assert.equal(statsDetail(), null);
		assert.equal(cacheRow(), null);
		assert.equal(summary().textContent, collapsedSummary);

		await act(async () => summary().click());
		await act(async () => summary().dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert(statsDetail(), "pointerdown on the toggle stays inside");
		await act(async () => host.querySelector('[data-testid="stats-model"]')!.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(statsDetail(), null, "the sibling model control counts as outside");
		assert.equal(summary().getAttribute("aria-expanded"), "false");

		await act(async () => summary().click());
		await act(async () => document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(statsDetail(), null, "outside pointer closes the portal");

		await act(async () => summary().click());
		const escape = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(escape, { key: "Escape" });
		await act(async () => summary().dispatchEvent(escape));
		assert.equal(statsDetail(), null, "Escape closes the portal via the interaction layer");
		assert(escape.defaultPrevented);
		assert.equal(summary().getAttribute("aria-expanded"), "false");
		const project = (turns: TurnUsage[]) => root.render(<InteractionLayersProvider><SessionStatsFixture turns={turns} view={false}
			pricing={{ cost: 2.6449936, referenceTurns: ["turn"], unpriced: turns.length - 1, turnCosts: { turn: 2.6449936, missing: null } }} />
		</InteractionLayersProvider>);
		await act(async () => project([turn(undefined)]));
		assert.ok(summary().textContent?.includes("≈$2.6450"));
		await act(async () => summary().click());
		assert.match(statsDetail()!.textContent!, /Estimated cost/);
		assert.match(statsDetail()!.querySelector("[data-testid=stats-reference]")!.textContent!, /reference rates.*1 \/ 1/);
		assert.match(cacheRow()!.textContent!, /Not reported/);
		await act(async () => project([turn(0)]));
		assert.match(cacheRow()!.textContent!, /0\.0%/);
		await act(async () => project([turn(900), { ...turn(undefined), id: "missing" }]));
		assert.match(cacheRow()!.textContent!, /Recorded cache hit rate81\.8%/);
		assert.match(statsDetail()!.textContent!, /Calls reporting cache reads1 \/ 2/);
		assert.match(statsDetail()!.textContent!, /Estimated cost \(partial\)/);

		// One shared frame for the opening totals; the semantic values never roll.
		await act(async () => summary().click());
		const frames = new Map<number, FrameRequestCallback>();
		let nextId = 0;
		let reduce = false;
		const saved = { matchMedia: window.matchMedia, requestAnimationFrame: window.requestAnimationFrame,
			cancelAnimationFrame: window.cancelAnimationFrame };
		Object.assign(window, {
			matchMedia: (query: string) => ({ matches: query.includes("no-preference") && !reduce }),
			requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextId, callback); return nextId; },
			cancelAnimationFrame: (id: number) => frames.delete(id),
		});
		try {
			await act(async () => summary().click());
			const panel = statsDetail()!;
			assert.equal(frames.size, 1);
			assert.ok(panel.querySelector('[aria-hidden="true"][data-frame="0k"]'));
			assert.ok(panel.querySelector('[data-frame="≈$0.0000"]'));
			assert.ok(panel.textContent?.includes("≈$2.6450"));
			await act(async () => project([turn(900)]));
			assert.equal(cacheRow()?.textContent, "Cache hit rate90.0%");
			assert.equal(cacheRow()?.querySelector("[data-frame]"), null, "updated totals snap to the new value");
			const finish = frames.get(nextId)!;
			frames.clear();
			finish(performance.now() + 500);
			assert.equal(panel.querySelector("[data-frame]"), null);
			await act(async () => project([turn(0)]));
			assert.equal(frames.size, 0, "updates do not replay the animation");
			await act(async () => summary().click());
			await act(async () => summary().click());
			assert.equal(frames.size, 1);
			await act(async () => summary().click());
			assert.equal(frames.size, 0, "closing cancels the pending frame");
			reduce = true;
			await act(async () => summary().click());
			assert.equal(frames.size, 0);
			assert.equal(statsDetail()!.querySelector("[data-frame]"), null);
			assert.ok(statsDetail()!.textContent?.includes("42k"));
		} finally {
			Object.assign(window, saved);
		}
	} finally {
		await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch;
	}
});
