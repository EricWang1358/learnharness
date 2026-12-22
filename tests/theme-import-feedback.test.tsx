import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { ThemeCards } from "../components/settings/theme-cards.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { BUILTIN_THEMES } from "../src/core/index.ts";

test("theme import reports current refusals without losing the latest success to an older attempt", async () => {
  const dom = parseHTML("<html><body><main></main></body></html>");
  const host = dom.document.querySelector("main")!;
  const theme = BUILTIN_THEMES[0];
  assert.ok(theme);
  const accepted = { ...theme, id: "fixture-theme", name: "Fixture theme", builtin: false };
  const requests: Array<{name: string; pending: PromiseWithResolvers<Response>}> = [];
  const imported: string[] = [];
  let picks = 0;
  const globals = { React, document: dom.document, window: dom.window, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
    async fetch(url: RequestInfo | URL, init?: RequestInit) {
      assert.equal(url, "/api/themes");
      assert.equal(init?.method, "POST");
      const name = JSON.parse(String(init?.body)).name as string;
      const pending = Promise.withResolvers<Response>();
      requests.push({ name, pending });
      return pending.promise;
    },
  };
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis,key)] as const);
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const restore = installModalDom(dom);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LanguageProvider initial="en"><ThemeCards themes={[theme]} active={theme} appearance={undefined}
      onSelect={() => assert.fail("no selection")} onRemoved={() => assert.fail("no removal")} onImported={entry => { imported.push(entry.id); }} />
    </LanguageProvider>));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="theme-import"]');
    const input = host.querySelector<HTMLInputElement>('[data-testid="theme-import-file"]');
    const other = host.querySelector<HTMLButtonElement>('[data-testid="theme-export"]');
    const status = host.querySelector('[role="status"]');
    assert.ok(button && input && other && status);
    const visible = () => button.querySelector('[data-testid="theme-import-error"]')?.textContent ?? "";
    const channels = () => host.querySelectorAll('[role="status"], [role="alert"], [role="log"], [aria-live]:not([aria-live="off"])');
    input.click = () => { picks++; };
    const choose = async (file: File) => {
      assert.equal(button.disabled, false, "the ordinary picker remains reachable before the prior file read settles");
      const before = picks;
      await act(async () => button.click());
      assert.equal(picks, before + 1);
      await act(async () => {
        Object.defineProperty(input, "files", { configurable: true, value: [file] });
        input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
      assert.equal(input.value, "");
    };
    const file = (name: string) => new File([JSON.stringify({ name })], "inert-theme.json");
    const reply = (index: number, response: Response) => act(async () => { requests[index]!.pending.resolve(response); });

    await choose(file("First"));
    assert.equal(button.disabled, true);
    assert.equal(other.disabled, false);
    assert.equal(status.textContent, "");
    await act(async () => other.focus());
    assert.equal(dom.document.activeElement, other);
    await reply(0, Response.json({ error: "Fixture refusal" }, { status: 422 }));
    assert.equal(visible(), "Fixture refusal");
    const currentRefusal = status.textContent;
    assert.deepEqual([...channels()], [status], "the import owns only one existing status channel");
    assert.equal(dom.document.activeElement, other);
    assert.equal(button.disabled, false);
    assert.deepEqual(requests.map(entry => entry.name), ["First"]);
    assert.deepEqual(imported, []);

    await choose(new File(["not JSON"], "inert-theme.json"));
    const malformed = { visible: visible(), status: status.textContent };
    assert.equal(requests.length, 1, "a local parse refusal never sends a request");
    assert.equal(button.disabled, false);
    assert.equal(dom.document.activeElement, other);

    const parked = Promise.withResolvers<string>();
    const old = file("Older");
    Object.defineProperty(old, "text", { value: () => parked.promise });
    await choose(old);
    assert.equal(button.disabled, false, "reading a local selection does not disable the Import tile");
    assert.equal(requests.length, 1);
    await choose(file("Latest"));
    assert.deepEqual(requests.map(entry => entry.name), ["First", "Latest"]);
    await act(async () => { parked.resolve('{"name":"Older"}'); });
    assert.deepEqual(requests.map(entry => entry.name), ["First", "Latest", "Older"]);
    await reply(1, Response.json({ theme: accepted }, { status: 201 }));
    assert.equal(status.textContent, "Theme imported.");
    assert.equal(visible(), "");
    assert.deepEqual(imported, [accepted.id]);
    await reply(2, Response.json({ error: "Older fixture refusal" }, { status: 422 }));
    const afterRetired = {
      visible: visible(), status: status.textContent, checked: !!button.querySelector(".lucide-check"),
    };
    assert.deepEqual([...channels()], [status]);
    assert.equal(dom.document.activeElement, other);
    assert.deepEqual(requests.map(entry => entry.name), ["First", "Latest", "Older"]);
    assert.deepEqual(imported, [accepted.id]);
    assert.deepEqual({ currentRefusal, malformed, afterRetired }, {
      currentRefusal: "Fixture refusal",
      malformed: { visible: "inert-theme.json is not valid JSON", status: "inert-theme.json is not valid JSON" },
      afterRetired: { visible: "", status: "Theme imported.", checked: true },
    });
  } finally {
    try { await act(async () => root.unmount()); }
    finally {
      restore();
      for (const [key, desc] of saved) if (desc) Object.defineProperty(globalThis, key, desc); else Reflect.deleteProperty(globalThis, key);
    }
  }
});