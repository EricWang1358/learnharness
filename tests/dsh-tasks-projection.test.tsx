import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { AssistantInfo, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const oldPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { Tasks } = await import("../components/dsh/task-list.tsx");
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
if (oldPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = oldPrefix;

const rows = (n: number): AssistantInfo[] => Array.from({ length: n }, (_, i) => ({
  id: "projection-fixture-" + i, title: "Fixture task " + i, kind: i === 1 || i === 2 ? "notes" : "work",
  course: i >= n - 2 ? "B" : "A", stage: "Fixture", status: i === 0 ? "review" : "completed",
  permission: "read-only", created: 1000, updated: i === 4 || i === 5 ? 10000 : 2000 + i,
  spaceId: "fixture", ...(i === 1 || i === 2 ? {file: "notebook.md", unchanged: true} : {}),
}));

test("Tasks reuses its projection on notice expiry but not on a changed task snapshot or course", async t => {
  const dom = parseHTML("<html><head></head><body><main></main></body></html>");
  const { document } = dom;
  const host = document.querySelector("main")!;
  const state: WorkspaceView = {
    active: "fixture", spaces: [{ id: "fixture", name: "Fixture", root: "fixture:/root", output: "notes" }],
    courses: { A: { spaceId: "fixture", mode: "learn", permission: "read-only", notes: false },
      B: { spaceId: "fixture", mode: "learn", permission: "read-only", notes: false } },
    tasks: rows(12), approvals: [], traces: {}, creator: {}, permissions: [], defaultPermissions: [],
    defaultPermission: "read-only", flavor: { mode: "learn", autoNotes: false },
  };
  const calls: string[] = [];
  const globals = {
    React, window: dom.window, document, Event: dom.window.Event, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true,
    async fetch(url: RequestInfo | URL, init?: RequestInit) {
      assert.equal(url, "/api/dsh-workspace");
      if (init?.method !== "POST") { calls.push("overview"); return Response.json(state); }
      const payload = JSON.parse(String(init?.body)) as { action: string; task: string };
      assert.equal(payload.action, "task");
      assert.equal(payload.task, "projection-fixture-0");
      calls.push("focused-detail");
      return Response.json({ request: "Fixture focused detail", tools: [] });
    },
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis,key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis,key,{ configurable:true,writable:true,value });
  const restore = installModalDom(dom);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  let workspace!: NonNullable<ReturnType<typeof useWorkspace>>;
  const connect = () => ({ close() {}, onOpen() {}, onEvent() {} });
  const router = { bfcacheId: "projection-fixture", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  function Fixture() {
    workspace = useWorkspace()!;
    return <Tasks course={workspace.panel?.course} />;
  }
  let comparisons = 0;
  let filters = 0;
  const originalSort = Array.prototype.sort;
  const originalFilter = Array.prototype.filter;
  Array.prototype.sort = function(this: AssistantInfo[], compare?: (a: AssistantInfo, b: AssistantInfo) => number) {
    if (compare && typeof this[0]?.id === "string" && this[0].id.startsWith("projection-fixture-"))
      return originalSort.call(this, (a: AssistantInfo, b: AssistantInfo) => { comparisons++; return compare(a,b); });
    return originalSort.call(this, compare);
  };
  Array.prototype.filter = function(this: unknown[], predicate: (v: unknown, i: number, a: unknown[]) => unknown, thisArg?: unknown) {
    if (this === workspace?.state?.tasks) filters++;
    return originalFilter.call(this, predicate, thisArg);
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clearCounts = () => { comparisons = 0; filters = 0; };
  const readCounts = () => ({ filters, comparisons });
  const order = () => [...host.querySelectorAll('[data-testid="dsh-task"]')].map(row => row.querySelector("b")?.textContent);
  try {
    await act(async () => root.render(<PathnameContext.Provider value="/chat/A"><AppRouterContext.Provider value={router}>
      <ServerEventsProvider connect={connect}><InteractionLayersProvider><LanguageProvider initial="en">
        <WorkspaceProvider><Fixture /></WorkspaceProvider>
      </LanguageProvider></InteractionLayersProvider></ServerEventsProvider>
    </AppRouterContext.Provider></PathnameContext.Provider>));
    assert.deepEqual(calls, ["overview"]);
    assert.equal(order()[0], "Fixture task 0", "urgent task precedes newer completed tasks");
    assert.ok(order().indexOf("Fixture task 4") < order().indexOf("Fixture task 5"), "stable equal timestamps");
    assert.equal(host.querySelectorAll(".ds-note").length, 1, "same notebook groups in one card");
    const note = host.querySelector<HTMLButtonElement>(".ds-note > button");
    assert.ok(note);
    await act(async () => note.click());
    assert.equal(note.getAttribute("aria-expanded"), "true");
    await act(async () => workspace.show({tab:"tasks", task:"projection-fixture-0"}));
    const focused = host.querySelector<HTMLButtonElement>('button[title="Fixture task 0"]');
    assert.ok(focused);
    assert.equal(focused.getAttribute("aria-expanded"), "true");
    assert.deepEqual(calls, ["overview","focused-detail"]);
    await act(async () => focused.focus());
    const receipt = [];
    for (const n of [12,96]) {
      if (n > 12) {
        const old = workspace.state?.tasks;
        state.tasks = rows(n);
        clearCounts();
        await act(async () => { await workspace.reload(); });
        assert.notEqual(workspace.state?.tasks, old, "an accepted JSON snapshot replaces the task array");
        assert.ok(readCounts().comparisons > 0, "a new accepted task collection is projected");
      }
      const before = order();
      const reads = calls.length;
      const acceptedTasks = workspace.state?.tasks;
      await act(async () => workspace.notice("Fixture notice"));
      assert.match(host.querySelector("[role=status]")?.textContent ?? "", /Fixture notice/);
      clearCounts();
      await act(async () => t.mock.timers.tick(3500));
      assert.equal(host.querySelector(".ds-feedback"), null);
      receipt.push({ n, ...readCounts() });
      assert.equal(workspace.state?.tasks, acceptedTasks);
      assert.deepEqual(order(), before);
      assert.equal(document.activeElement, focused);
      assert.equal(note.getAttribute("aria-expanded"), "true");
      assert.equal(calls.length, reads, "notice lifecycle must neither read workspace nor task detail");
    }
    clearCounts();
    await act(async () => workspace.show({tab:"tasks",course:"B"}));
    assert.deepEqual(order(), ["Fixture task 95","Fixture task 94"]);
    assert.ok(readCounts().filters > 0, "course change reprojects the accepted list");
    console.log("projection-counts", JSON.stringify(receipt));
    assert.deepEqual(receipt, [{n:12,filters:0,comparisons:0},{n:96,filters:0,comparisons:0}]);
  } finally {
    try { await act(async () => root.unmount()); }
    finally {
      Array.prototype.sort = originalSort; Array.prototype.filter = originalFilter; t.mock.timers.reset(); restore();
      for (const [key, desc] of previous) if (desc) Object.defineProperty(globalThis,key,desc); else Reflect.deleteProperty(globalThis,key);
    }
  }
});