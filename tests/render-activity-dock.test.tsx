import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActivitySection, formatElapsed, toBlobs, type ActivityFeed, type FeedExtraction } from "../components/activity-dock.tsx";
import { formatTokens, formatUsd } from "../components/usage-format.ts";
import { jobCost } from "../src/server/pricing.ts";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

// The section's pure layer: folds, formatting, and blob order — then the SSR
// render (blobs, "—" doctrine, the abort affordance, the always-present
// header — the sidebar's background-agents strip).

const NOW = Date.parse("2026-09-09T12:00:00Z");

/** A full CallUsage (its fields are undefined-valued, not optional). */
function step(inputTokens: number, outputTokens: number) {
	return { inputTokens, outputTokens, cacheReadTokens: undefined, cacheWriteTokens: undefined, reasoningTokens: undefined };
}

function job(over: Partial<ActivityFeed["jobs"][number]> = {}): ActivityFeed["jobs"][number] {
	return {
		id: "job-1",
		kind: "research",
		chatId: "c1",
		toolCallId: "t1",
		status: "running",
		activity: 'web_search: "sigma.js v3"',
		createdAt: new Date(NOW - 45_000).toISOString(),
		updatedAt: new Date(NOW - 1000).toISOString(),
		title: "Limits lesson",
		contextLimit: null,
		costUsd: jobCost({ usage: over.usage }),
		...over,
	};
}

describe("activity dock pure layer", () => {
	it("merges jobs + extractions oldest-first (the stable blob order)", () => {
		const feed: ActivityFeed = {
			jobs: [job({ id: "new", createdAt: new Date(NOW - 10_000).toISOString() })],
			extractions: [{ id: "cx", chatId: "cx", title: "Old lesson", phase: "auditing", startedAt: NOW - 100_000 }],
		};
		const blobs = toBlobs(feed);
		assert.equal(blobs.length, 2);
		const first = blobs[0]!;
		assert.equal(first.id, "cx"); // extraction started first
		assert.equal(first.process, "extraction");
		assert.equal(first.phase, "auditing");
		assert.equal(blobs[1]!.id, "new");
	});

	it("standalone plugin workers share native row accounting without inventing a session identity", () => {
		const feed: ActivityFeed = { jobs: [], extractions: [], pluginWorkers: [{
			id: "my-plugin:task-1", taskId: "task-1", pluginId: "my-plugin", definitionId: "analyzer",
			status: "running", title: "My plugin · analyzer", model: { provider: "offline", id: "fixture" },
			createdAt: new Date(NOW - 10_000).toISOString(), updatedAt: new Date(NOW).toISOString(),
			activity: "tool: inspect", costUsd: 0.004, contextLimit: 10_000,
			usage: { model: "offline:fixture", inputTokens: 8000, outputTokens: 500, cacheReadTokens: 4000,
				cacheWriteTokens: 0, reasoningTokens: undefined, steps: 3,
				lastStep: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 20, reasoningTokens: undefined } },
		}] };
		const blob = toBlobs(feed)[0]!;
		assert.equal(blob.process, "plugin-worker");
		assert.equal(blob.chatId, undefined);
		assert.equal(blob.cost, 0.004);
		assert.equal(blob.model, "offline:fixture");
		assert.equal(blob.steps, 3);
		assert.deepEqual(blob.context, { used: 330, limit: 10_000 }, "last step, including cache buckets, not cumulative usage");
		const html = renderToStaticMarkup(<ActivitySection feed={feed} />);
		assert.match(html, /data-testid="activity-blob-plugin-worker"/);
		assert.match(html, /data-activity-id="my-plugin:task-1"/);
		assert.match(html, /My plugin · analyzer/);
		assert.match(html, /tool: inspect/);
		assert.match(html, /data-testid="activity-abort"/);
	});

	it("per-chunk jobs (owner, 2026-09-28): one source, N rows — unique ids (React keys), one chatId, part-suffixed titles", () => {
		const rows = [
			{ id: "src_a#1", chatId: "src_a", part: { i: 1, n: 2 }, title: "notes.md · 1/2", phase: "extracting", startedAt: NOW - 1000 },
			{ id: "src_a#2", chatId: "src_a", part: { i: 2, n: 2 }, title: "notes.md · 2/2", phase: "queued", startedAt: NOW - 500 },
		] as FeedExtraction[];
		const blobs = toBlobs({ jobs: [], extractions: rows });
		assert.equal(blobs.length, 2, "one blob per chunk job");
		assert.deepEqual(blobs.map((b) => b.id), ["src_a#1", "src_a#2"], "unique row ids — no duplicate React keys");
		assert.ok(blobs.every((b) => b.chatId === "src_a"), "abort identity stays source-scoped");
	});

	it("uses the server's Pi price projection; absent pricing is null, never zero", () => {
		const priced = job({
			usage: {
				model: "openrouter:z-ai/glm-5.3-flash",
				inputTokens: 10_000,
				outputTokens: 1000,
				cacheReadTokens: 5000,
				cacheWriteTokens: 0,
				reasoningTokens: 0,
				steps: 2,
			},
		});
		const blob = toBlobs({ jobs: [priced], extractions: [] })[0]!;
		// Pi-normalized fresh input is priced directly, never reduced by reads.
		// pi-ai 1.10.0 glm-5.3-flash: 0.105/0.34/0.02 per 1M → 0.00105 + 0.00034 + 0.00010 = 0.00149
		assert.equal(blob.cost, 0.00149);
		const missingProjection = toBlobs({ jobs: [{ ...priced, costUsd: undefined }], extractions: [] })[0]!;
		assert.equal(missingProjection.cost, null, "the browser must not invent a fallback price");
		const absent = toBlobs({ jobs: [job()], extractions: [] })[0]!;
		assert.equal(absent.cost, null);
	});

	it("a key-refused job reads as info — 'needs a provider key' (zero-keys wave, 66dbea9)", () => {
		const refused = job({
			status: "error",
			activity: "failed",
			// the runner composes the envelope's error verbatim (invariant tail)
			error: "No OpenRouter key is set — add one in Settings → Providers",
		});
		const blob = toBlobs({ jobs: [refused], extractions: [] })[0]!;
		assert.equal(blob.activity, "needs a provider key");
	});

	it("a models-refused job reads as info — 'needs model setup', not 'failed' (BYOK, 2026-09-22)", () => {
		const refused = job({
			status: "error",
			activity: "failed",
			error: "No model configured — set up your models first (missing: vision)",
		});
		const blob = toBlobs({ jobs: [refused], extractions: [] })[0]!;
		assert.equal(blob.activity, "needs model setup");
		// A real failure keeps the runner's honest wording.
		const crashed = job({ status: "error", activity: "failed", error: "FAILED: headless crashed" });
		const real = toBlobs({ jobs: [crashed], extractions: [] })[0]!;
		assert.equal(real.activity, "failed");
	});

	it("context line = LAST step's tokens vs the model limit, never a cumulative sum", () => {
		const base = {
			model: "openrouter:z-ai/glm-5.3-flash",
			inputTokens: 400_000, // running total (much bigger — must NOT feed the line)
			outputTokens: 8_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			reasoningTokens: 0,
			steps: 5,
		};
		const withLast = job({
			usage: { ...base, lastStep: step(90_000, 2_000) },
			// The amendment (owner 2026-09-23): the limit is the server's
			// live-catalog join riding the feed — the dock never resolves it.
			contextLimit: 131_072,
		});
		const blob = toBlobs({ jobs: [withLast], extractions: [] })[0]!;
		assert.equal(blob.context?.used, 92_000);
		assert.equal(blob.context?.limit, 131_072);
		// No lastStep yet (capture pending) → "—", even though usage exists.
		const stripped = toBlobs({ jobs: [job({ usage: { ...base } })], extractions: [] })[0]!;
		assert.equal(stripped.context, null);
		// Model missing from the live catalog (historical session,
		// package update) → the feed carries null → no context line.
		const uncatalogued = toBlobs({
			jobs: [job({ usage: { ...base, model: "nope/unknown", lastStep: step(5, 5), } })],
			extractions: [],
		})[0]!;
		assert.equal(uncatalogued.context, null);
		// The numerator is the same cache-inclusive fold the session meter
		// uses (context-meter audit, owner 2026-09-23): provider "input"
		// EXCLUDES cacheRead/cacheWrite, so input+output alone reads wildly
		// low on cache-heavy jobs — 10k+0.5k+120k+30k = 160.5k, not 10.5k.
		const cached = toBlobs({
			jobs: [
				job({
					usage: {
						...base,
						lastStep: {
							inputTokens: 10_000,
							outputTokens: 500,
							cacheReadTokens: 120_000,
							cacheWriteTokens: 30_000,
							reasoningTokens: undefined,
						},
					},
					contextLimit: 200_000,
				}),
			],
			extractions: [],
		})[0]!;
		assert.equal(cached.context?.used, 160_500);
		assert.equal(cached.context?.limit, 200_000);
	});

	it("extraction blobs carry no money/context (—, the doctrine)", () => {
		const blob = toBlobs({
			jobs: [],
			extractions: [{ id: "cx", chatId: "cx", title: "T", phase: "extracting", startedAt: NOW }],
		})[0]!;
		assert.equal(blob.cost, null);
		assert.equal(blob.context, null);
	});

	it("formatElapsed ticks compactly", () => {
		assert.equal(formatElapsed(45_000), "45s");
		assert.equal(formatElapsed(184_000), "3m 04s");
		assert.equal(formatElapsed(4_320_000), "1h 12m");
	});

	it("formatUsd keeps four decimals under $1, two above", () => {
		assert.equal(formatUsd(0.0014), "$0.0014");
		assert.equal(formatUsd(1.5), "$1.50");
	});

	it("formatTokens trims (never 38.0k)", () => {
		assert.equal(formatTokens(38_000), "38k");
		assert.equal(formatTokens(1_234_567), "1.2M");
		assert.equal(formatTokens(950), "950");
	});
});

describe("activity section render", () => {
	it("renders the ALWAYS-PRESENT header when idle — empty means empty, nothing hides", () => {
		const html = renderToStaticMarkup(<ActivitySection feed={{ jobs: [], extractions: [] }} />);
		assert.match(html, /data-testid="activity-section"/);
		assert.match(html, /Background agents/);
		assert.doesNotMatch(html, /activity-blob-(job|extraction)/, "no rows while idle");
		assert.doesNotMatch(html, /activity-total-cost/, "the cost span is population, not decoration");
	});

	it("renders one blob per running process with cost, elapsed, and the abort affordance", () => {
		const html = renderToStaticMarkup(
			<ActivitySection
				feed={{
					jobs: [job({ id: "j1", kind: "demo", activity: "building sandbox…", title: "Chain-rule demo" })],
					extractions: [{ id: "cx", chatId: "cx", title: "Old lesson", phase: "merging", startedAt: NOW - 60_000 }],
				}}
			/>,
		);
		assert.match(html, /data-testid="activity-section"/);
		assert.match(html, /data-testid="activity-blob-job"/);
		assert.match(html, /data-testid="activity-blob-extraction"/);
		assert.match(html, /Chain-rule demo/);
		assert.match(html, /building sandbox…/);
		assert.match(html, /Extraction — merging/);
		// Unpriced job → "—", never $0.0000 (doctrine); both blobs show it.
		assert.match(html, /activity-blob-cost[^>]*>—</);
		assert.match(html, /data-testid="activity-abort"/, "END on the blob face, popover-independent");
		assert.match(html, /\bEnd\b/, "the explicit END button");
		assert.match(html, /Background agents/);
		// Total cost: nothing priced → "—" in the header.
		assert.match(html, /activity-total-cost[^>]*>—</);
		// Truncation-reveals KEEP native title (tooltip wave mechanism rule):
		// the truncated activity + title spans carry title= — a styled
		// tooltip adds nothing over an ellipsis reveal.
		assert.match(html, /title="building sandbox…"/);
	});


	it("shows total running cost when jobs are priced", () => {
		const usage = {
			model: "openrouter:z-ai/glm-5.3-flash",
			inputTokens: 10_000,
			outputTokens: 1000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			reasoningTokens: 0,
			steps: 1,
		};
		const html = renderToStaticMarkup(
			<ActivitySection
				feed={{
					jobs: [
						job({ id: "a", usage }),
						job({ id: "b", usage, createdAt: new Date(NOW - 20_000).toISOString() }),
					],
					extractions: [],
				}}
			/>,
		);
		// two identical priced jobs → 2 × $0.00139 = $0.00278 → $0.0028 total
		// (pi-ai 1.10.0 glm-5.3-flash: 0.105/0.34 per 1M)
		assert.match(html, /activity-total-cost[^>]*>\$0\.0028</);
	});


	for (const [lang, wholeTitle, partialTitle, suffix] of [
		["en", "Total running cost (inferred)", "Estimated cost (partial)", "(partial)"],
		["zh", "估算总费用", "预估费用（部分）", "（部分估算）"],
	] as const) {
		it("marks mixed activity estimates as partial without changing billing labels (" + lang + ")", () => {
			const usage = {
				model: "custom:fixture", inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
				cacheWriteTokens: 0, reasoningTokens: undefined, steps: 1,
			};
			const knownZero = { ...job({ id: "priced-zero" }), costUsd: 0 };
			const knownOther = { ...job({ id: "priced-other" }), costUsd: 0.125 };
			const unknown = { ...job({ id: "unknown" }), costUsd: null, usage };
			const plan = { ...job({ id: "plan" }), costUsd: null, usage: { ...usage, model: "chatgpt:fixture" } };
			const extractions: FeedExtraction[] = [{ id: "fixture-extraction", chatId: "fixture-chat", title: "Fixture extraction", phase: "auditing", startedAt: NOW }];
			const unknownWorker: NonNullable<ActivityFeed["pluginWorkers"]>[number] = {
				id: "fixture:worker", taskId: "worker", pluginId: "fixture", definitionId: "report",
				status: "running", title: "Synthetic worker", model: { provider: "custom", id: "fixture" },
				createdAt: new Date(NOW - 1000).toISOString(), updatedAt: new Date(NOW).toISOString(),
				costUsd: null, contextLimit: null, usage,
			};
			const total = (jobs: ActivityFeed["jobs"], extras: Partial<Pick<ActivityFeed, "extractions" | "pluginWorkers">> = {}) => {
				const html = renderToStaticMarkup(
					<LanguageProvider initial={lang}><ActivitySection feed={{ jobs, extractions: [], ...extras }} /></LanguageProvider>,
				);
				const summary = parseHTML(html).document.querySelector('[data-testid="activity-total-cost"]');
				assert.ok(summary);
				return { text: summary.textContent, title: summary.getAttribute("title") };
			};
			assert.deepEqual(total([knownZero, unknown]), { text: "$0.0000 " + suffix, title: partialTitle });
			assert.deepEqual(total([knownZero, knownOther, plan], { pluginWorkers: [unknownWorker] }), {
				text: "$0.1250 + ChatGPT " + suffix, title: partialTitle,
			});
			assert.deepEqual(total([knownZero, knownOther, plan], { extractions }), { text: "$0.1250 + ChatGPT", title: wholeTitle });
			assert.deepEqual(total([knownZero]), { text: "$0.0000", title: wholeTitle });
			assert.deepEqual(total([unknown]), { text: "—", title: wholeTitle });
			assert.deepEqual(total([plan, unknown]), { text: "ChatGPT", title: wholeTitle });
		});
	}

	it("expanded card: END stays on the face row, the title isn't repeated (#450)", async () => {
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const globals = { window: dom.window, self: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
		const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		const root = createRoot(dom.document.querySelector("#root")!);
		try {
			const feed = { jobs: [job({ kind: "pdf", title: "STA301", activity: "pdf_render: 1-5 @150dpi" })], extractions: [] };
			await act(async () => { root.render(<ActivitySection feed={feed} />); });
			const face = dom.document.querySelector("button[aria-expanded]")!;
			await act(async () => { face.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
			const detail = dom.document.querySelector("[data-testid='activity-blob-detail']")!;
			assert.ok(detail, "the card expanded");
			// The END button is positioned against the face row only, so it
			// can't drift down onto the detail rows when the card grows.
			const abort = dom.document.querySelector("[data-testid='activity-abort']")!;
			assert.equal(abort.parentElement, face.parentElement);
			assert.equal(detail.contains(face.parentElement!), false);
			assert.match(face.parentElement!.className, /\brelative\b/);
			// The face already shows the title (with its title= reveal); the
			// detail keeps only the full, wrapped activity line.
			assert.doesNotMatch(detail.textContent!, /STA301/);
			assert.match(detail.textContent!, /pdf_render: 1-5 @150dpi/);
			assert.equal(face.querySelector("[title='STA301']")?.textContent, "STA301");
		} finally {
			await act(async () => root.unmount());
			for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
		}
	});

	const stopCases: { label: string; feed: ActivityFeed; request: { kind: string; id: string } }[] = [
		{ label: "job", feed: { jobs: [job({ id: "pdf-job", kind: "pdf" })], extractions: [] }, request: { kind: "job", id: "pdf-job" } },
		{ label: "plugin worker", feed: { jobs: [], extractions: [], pluginWorkers: [{
			id: "fixture-plugin:task-1", taskId: "task-1", pluginId: "fixture-plugin", definitionId: "worker",
			status: "running", title: "Fixture worker", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
			model: { provider: "offline", id: "fixture" }, costUsd: null, contextLimit: null,
		}] }, request: { kind: "plugin-worker", id: "fixture-plugin:task-1" } },
		{ label: "extraction chunk", feed: { jobs: [], extractions: [{
			id: "source-1#2", chatId: "source-1", part: { i: 2, n: 3 }, title: "Notes · 2/3", phase: "extracting", startedAt: NOW,
		}] }, request: { kind: "extraction", id: "source-1" } },
	];
	for (const { label, feed, request } of stopCases) it(`expanded ${label}: stop targets its process without toggling detail`, async (t) => {
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const globals = { window: dom.window, self: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
		const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		const calls: unknown[] = [];
		let finish!: (response: Response) => void;
		const pending = new Promise<Response>(resolve => { finish = resolve; });
		t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(url, "/api/activity/abort");
			assert.equal(init?.method, "POST");
			calls.push(JSON.parse(String(init?.body)));
			return pending;
		});
		const root = createRoot(dom.document.querySelector("#root")!);
		try {
			await act(async () => { root.render(<ActivitySection feed={feed} />); });
			const face = dom.document.querySelector("button[aria-expanded]")!;
			const stop = dom.document.querySelector("[data-testid='activity-abort']")!;
			assert.equal(face.contains(stop), false, "stop is a sibling control, never a nested button");
			assert.equal(stop.getAttribute("type"), "button");
			assert.match(stop.getAttribute("aria-label")!, /^End /);
			await act(async () => { face.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
			assert.equal(face.getAttribute("aria-expanded"), "true");
			await act(async () => { stop.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
			assert.deepEqual(calls, [request]);
			assert.equal(face.getAttribute("aria-expanded"), "true", "stop must not collapse the disclosure");
			assert.equal(stop.getAttribute("aria-disabled"), "true", "pending cancellation is guarded without moving focus");
			assert.equal(stop.hasAttribute("disabled"), false);
			assert.match(dom.document.querySelector("[role='status']")!.textContent!, /Stopping…/);
			await act(async () => { finish(Response.json({ ok: true })); });
			await act(async () => { root.render(<ActivitySection feed={{ jobs: [], extractions: [] }} />); });
			assert.equal(dom.document.querySelector("[data-testid='activity-abort']"), null, "settled feed removes the control");
		} finally {
			finish(Response.json({ ok: true }));
			await act(async () => root.unmount());
			for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
		}
	});
});

describe("Activity Dock retry regression", () => {
	it("lets a collapsed extraction retry End after a rejected stop request", async (t) => {
		const request = { kind: "extraction", id: "fixture-source" };
		const title = "Synthetic course extraction";
		const feed: ActivityFeed = {
			jobs: [], pluginWorkers: [], extractions: [{
				id: "fixture-source#2", chatId: request.id, part: { i: 2, n: 3 }, title, phase: "embedding", startedAt: NOW,
			}, {
				id: "fixture-source#3", chatId: request.id, part: { i: 3, n: 3 }, title: "Sibling chunk", phase: "queued", startedAt: NOW,
			}],
		};
		const empty: ActivityFeed = { jobs: [], pluginWorkers: [], extractions: [] };
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const globals = { window: dom.window, self: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
		const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		const calls: unknown[] = [];
		const deferred = () => {
			let settle!: (response: Response) => void;
			const promise = new Promise<Response>(resolve => { settle = resolve; });
			return { promise, settle };
		};
		const first = deferred(), second = deferred();
		t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(String(url), "/api/activity/abort");
			assert.equal(init?.method, "POST");
			calls.push(JSON.parse(String(init?.body)));
			const attempt = [first, second][calls.length - 1];
			assert.ok(attempt, "unexpected duplicate stop");
			return attempt.promise;
		});
		const root = createRoot(dom.document.querySelector("#root")!);
		const click = async (node: Element) => act(async () => { node.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
		try {
			await act(async () => { root.render(<ActivitySection feed={feed} />); });
			const row = dom.document.querySelector("[data-activity-id='fixture-source#2']")!;
			const details = () => row.querySelector("[data-testid='activity-blob-detail']");
			const stop = row.querySelector<HTMLButtonElement>("[data-testid='activity-abort']")!;
			const initialName = stop.getAttribute("aria-label") ?? "";
			const status = row.querySelector<HTMLElement>("[role='status']");
			const blocked = () => stop.hasAttribute("disabled") || stop.getAttribute("aria-disabled") === "true";
			assert.ok(initialName.includes(title));
			assert.equal(details(), null);

			await click(stop);
			assert.deepEqual(calls, [request]);
			assert.ok(blocked(), "guard while first request is in flight");
			if (!stop.hasAttribute("disabled")) {
				await click(stop); // aria-disabled alone does not block a click.
				assert.deepEqual(calls, [request], "pending aria-disabled control needs an actual handler guard");
			}
			const sibling = dom.document.querySelector("[data-activity-id='fixture-source#3'] [data-testid='activity-abort']")!;
			const siblingBlockedWhileRequest = sibling.getAttribute("aria-disabled") === "true";
			await click(sibling);
			assert.deepEqual(calls, [request], "sibling abort shares the same in-flight source request");
			const statusEls = [...dom.document.querySelectorAll("[role='status']")];
			assert.equal(statusEls.filter(el => !!el.textContent).length, 1, "one source stop has only one live announcement");

			await act(async () => { first.settle(new Response(null, { status: 503 })); });
			assert.equal(blocked(), false, "an abort refusal must re-enable the same control for a retry");
			assert.equal(details(), null, "failure or retry must not expand the row");
			const retryName = stop.getAttribute("aria-label") ?? "";
			assert.notEqual(retryName, initialName);
			assert.ok(retryName.includes(title));
			assert.match(retryName, /retry|again/i);
			assert.ok(status, "mount an independent live status before stopping");
			assert.equal(row.querySelector("[role='status']"), status);
			assert.match(status.textContent ?? "", /failed|could not|unable|try again/i);

			await click(stop);
			assert.deepEqual(calls, [request, request], "retry targets the source ID, not the chunk row ID");
			assert.ok(blocked(), "guard while retry is in flight");
			assert.match(status.textContent ?? "", /stopping|ending/i);
			await act(async () => { second.settle(Response.json({ ok: true })); });
			assert.ok(row.isConnected, "acknowledgement isn't completion; respect the feed");
			await click(sibling);
			assert.deepEqual(calls, [request, request], "no duplicate stop after acknowledgement while the same run is in the feed");
			assert.ok(siblingBlockedWhileRequest, "all chunks must announce their End control as unavailable during the request");
			assert.equal(sibling.getAttribute("aria-disabled"), "true", "all chunks are still guarded while the acknowledgement is in the feed");
			const remainingChunk: ActivityFeed = { ...feed, extractions: [feed.extractions[1]!] };
			await act(async () => { root.render(<ActivitySection feed={remainingChunk} />); });
			assert.equal(row.isConnected, false, "the initiating chunk is no longer listed");
			assert.equal(sibling.getAttribute("aria-disabled"), "true", "the originally targeted sibling is still listed");
			await click(sibling);
			assert.deepEqual(calls, [request, request]);

			await act(async () => { root.render(<ActivitySection feed={empty} />); });
			assert.equal(dom.document.querySelector("[data-testid='activity-abort']"), null);

			const nextRun: ActivityFeed = { ...feed, extractions: [{ ...feed.extractions[0]!, startedAt: NOW + 5000 }] };
			await act(async () => { root.render(<ActivitySection feed={nextRun} />); });
			const nextStop = dom.document.querySelector<HTMLButtonElement>("[data-testid='activity-abort']");
			assert.ok(nextStop && nextStop.getAttribute("aria-disabled") !== "true");
			assert.equal(dom.document.querySelector("[role='status']")?.textContent, "");
			assert.deepEqual(calls, [request, request]);
		} finally {
			await act(async () => {
				first.settle(Response.json({ ok: true }));
				second.settle(Response.json({ ok: true }));
				root.unmount();
			});
			for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
		}
	});


	for (const responseStatus of [200, 503] as const) {
		it("preserves the stop control across a preparing row's first chunk (" + responseStatus + ")", async (t) => {
			const request = { kind: "extraction", id: "fixture-source" };
			const preparing: FeedExtraction = {
				id: request.id, chatId: request.id, title: "Queued fixture", phase: "queued", startedAt: NOW,
			};
			const firstChunk: FeedExtraction = {
				...preparing, id: request.id + "#1", part: { i: 1, n: 2 }, title: "Chunk 1", phase: "extracting",
			};
			const dom = parseHTML("<html><body><div id='root'></div></body></html>");
			const globals = { window: dom.window, self: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
				Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
			const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
			Object.assign(globalThis, globals);
			const restore = installModalDom(dom);
			const calls: unknown[] = [];
			const response = Promise.withResolvers<Response>();
			t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
				assert.equal(url, "/api/activity/abort");
				assert.equal(init?.method, "POST");
				calls.push(JSON.parse(String(init?.body)));
				return calls.length === 1 ? response.promise : Response.json({ ok: true });
			});
			const root = createRoot(dom.document.querySelector("#root")!);
			const render = async (row: FeedExtraction) => act(async () => {
				root.render(<ActivitySection feed={{ jobs: [], extractions: [row] }} />);
			});
			const button = () => dom.document.querySelector<HTMLButtonElement>("[data-testid='activity-abort']")!;
			const live = () => dom.document.querySelector<HTMLElement>("[role='status']")!;
			const click = async (node: Element) => act(async () => { node.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
			try {
				await render(preparing);
				const stop = button(), status = live();
				await act(async () => { stop.focus(); });
				await click(stop);
				assert.deepEqual(calls, [request]);
				await render(firstChunk);
				const blockedDuringRename = button().getAttribute("aria-disabled") === "true";
				const pendingDuringRename = live().textContent;

				await act(async () => { response.resolve(new Response(null, { status: responseStatus })); });
				if (responseStatus === 200) {
					await click(button());
					assert.deepEqual(calls, [request], "a successful stop remains guarded after a same-run row rename");
					assert.equal(button().getAttribute("aria-disabled"), "true");
				} else {
					assert.match(live().textContent ?? "", /failed|try again/i, "refusal offers retry on the renamed row");
					assert.match(button().getAttribute("aria-label") ?? "", /^Retry /);
					assert.equal(button().getAttribute("aria-disabled"), null);
				}
				assert.ok(blockedDuringRename, "the in-flight target does not change when the row becomes its first chunk");
				assert.match(pendingDuringRename ?? "", /Stopping/);
				assert.equal(button(), stop, "rename preserves the focused End button");
				assert.equal(dom.document.activeElement, stop);
				assert.equal(live(), status, "keep the same status node");
				assert.equal([...dom.document.querySelectorAll("[role='status']")].filter(node => !!node.textContent).length, 1);
				if (responseStatus === 503) {
					await click(button());
					assert.deepEqual(calls, [request, request], "only explicit retry sends another source stop");
				}

				await render({ ...firstChunk, startedAt: NOW + 5000 });
				assert.equal(button().getAttribute("aria-disabled"), null, "a genuinely new run remains actionable");
				assert.notEqual(button(), stop);
				assert.equal(live().textContent, "");
			} finally {
				await act(async () => { response.resolve(Response.json({ ok: true })); root.unmount(); });
				restore();
				for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
			}
		});
	}
});

it("keeps both elapsed labels current without moving focus or restarting the clock on feed updates", async (t) => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const globals = { window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreDom = installModalDom(dom);
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: NOW });
	t.mock.method(globalThis, "fetch", async () => { assert.fail("display-only clock must not issue a request"); });
	const root = createRoot(dom.document.querySelector("#root")!);
	const empty = { jobs: [], extractions: [] };
	const pending = job({ createdAt: new Date(NOW - 59_000).toISOString(), costUsd: null });
	const render = (feed: ActivityFeed) => act(async () => { root.render(<ActivitySection feed={feed} />); });
	const timer = () => dom.document.querySelector<HTMLElement>('[data-testid="activity-blob-elapsed"]')!;
	try {
		await render(empty);
		assert.equal(timer(), null);
		await render({ jobs: [pending], extractions: [] });
		const label = timer();
		const face = dom.document.querySelector<HTMLButtonElement>('[data-testid="activity-blob-job"] button')!;
		await act(async () => { face.click(); });
		const details = dom.document.querySelector('[data-testid="activity-blob-detail"]')!;
		const stop = dom.document.querySelector<HTMLButtonElement>('[data-testid="activity-abort"]')!;
		stop.focus();
		assert.equal(label.textContent, "59s");
		await act(async () => { t.mock.timers.tick(500); });
		await render({ jobs: [{ ...pending, activity: "Current synthetic progress" }], extractions: [] });
		assert.ok(details.textContent?.includes("Current synthetic progress"));
		await act(async () => { t.mock.timers.tick(500); });
		assert.equal(timer(), label);
		assert.equal(label.textContent, "1m 00s");
		assert.ok(details.textContent?.includes("1m 00s"));
		assert.equal(face.getAttribute("aria-expanded"), "true");
		assert.equal(dom.document.activeElement, stop);
		await render(empty);
		await act(async () => { t.mock.timers.tick(4_000); });
		assert.equal(timer(), null);
		await render({ jobs: [{ ...pending, id: "next", createdAt: new Date(NOW + 5_000).toISOString() }], extractions: [] });
		await act(async () => { t.mock.timers.tick(1_000); });
		assert.equal(timer().textContent, "1s");
	} finally {
		await act(async () => root.unmount());
		t.mock.timers.reset();
		restoreDom();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});

it("the first visible activity samples the current clock before the next tick", async (t) => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const globals = { window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: NOW });
	const startInterval = t.mock.method(globalThis, "setInterval");
	const stopInterval = t.mock.method(globalThis, "clearInterval");
	t.mock.method(globalThis, "fetch", async () => { assert.fail("display-only activity does not issue requests"); });
	const root = createRoot(dom.document.querySelector("#root")!);
	const render = (feed: ActivityFeed) => act(async () => { root.render(<ActivitySection feed={feed} />); });
	const empty = { jobs: [], extractions: [] };
	const elapsed = () => dom.document.querySelector('[data-testid="activity-blob-elapsed"]')?.textContent;
	const activeFeed = (id: string, age: number): ActivityFeed => ({
		jobs: [job({ id, createdAt: new Date(Date.now() - age).toISOString(), costUsd: null })], extractions: [],
	});
	try {
		await render(empty);
		await act(async () => t.mock.timers.tick(12_000));
		assert.equal(elapsed(), undefined);
		assert.equal(startInterval.mock.callCount(), 0, "the initially empty feed has no clock");
		await render(activeFeed("first-presented", 8_000));
		const initial = elapsed();
		assert.equal(startInterval.mock.callCount(), 1);
		await act(async () => t.mock.timers.tick(500));
		assert.equal(elapsed(), initial, "the heartbeat is still one second");
		await act(async () => t.mock.timers.tick(500));
		assert.equal(elapsed(), "9s", "existing active tick is still current");

		await render(empty);
		assert.equal(stopInterval.mock.callCount(), 1, "row removal stops the clock");
		await act(async () => t.mock.timers.tick(12_000));
		assert.equal(startInterval.mock.callCount(), 1, "no replacement clock runs while empty");
		assert.equal(elapsed(), undefined, "empty activity still renders no elapsed label");
		await render(activeFeed("subsequent-presented", 5_000));
		const resumed = elapsed();
		assert.equal(startInterval.mock.callCount(), 2);
		await act(async () => t.mock.timers.tick(1_000));
		assert.equal(elapsed(), "6s");
		assert.deepEqual([initial, resumed], ["8s", "5s"], "accepted active rows should be accurate before one more interval");
	} finally {
		await act(async () => root.unmount());
		startInterval.mock.restore();
		stopInterval.mock.restore();
		t.mock.timers.reset();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
