import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { DiagnosticCopy, safeDiagnosticText } from "../components/dsh/diagnostic-copy.tsx";
import { DshMessageError, DshTurnError } from "../components/dsh-turn-error.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { diagnosticDisplayId } from "../src/core/dsh-diagnostic.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

test("model labels reject Windows paths but preserve provider and model names", () => {
	assert.equal(diagnosticDisplayId("C:/资料/模型"), undefined);
	assert.equal(diagnosticDisplayId("d:\\资料\\模型"), undefined);
	assert.equal(diagnosticDisplayId("vendor/model:free"), "vendor/model:free");
});

test("shareable errors preserve relative names and useful codes without paths, credentials or service URLs", () => {
	const useful = "AUTH / invalid_api_key\nHTTP 401\nopenrouter/deepseek/deepseek-flash\n概率论/第三章.pdf";
	const privateLines = [
		"Authorization: Bearer hidden", "Set-Cookie: S=hidden; HttpOnly", "DEEPSEEK_API_KEY=hidden",
		'{"apiKey": "hidden"}', "X-LearnHarness-Desktop: hidden", "Bearer hidden", "sk-hidden",
		"访问 C:\\Users\\hidden Name\\data.pdf", "failed at /home/hidden user/doc.txt", "https://example.invalid/hidden",
		"\\\\hidden\\share", "-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----",
	];
	const result = safeDiagnosticText([useful, ...privateLines].join("\r\n"));
	assert.ok(result.startsWith(useful));
	assert.doesNotMatch(result, /hidden|example\.invalid/);
	assert.equal(safeDiagnosticText(result), result);
});

test("both diagnostic variants copy while collapsed, including the last line but no private request data", async t => {
	const f = await mountPluginChrome({ activate() {} }, null);
	t.after(f.close);
	const writes: string[] = [];
	const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
		clipboard: { async writeText(value: string) { writes.push(value); } },
	} });
	t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else Reflect.deleteProperty(globalThis, "navigator"); });
	const host = f.document.body;
	const copy = () => host.querySelector<HTMLButtonElement>('[data-testid="copy-diagnostic"]')!;
	let retries = 0;
	await f.render(<LanguageProvider initial="zh"><DshTurnError onRetry={() => { retries++; }} diagnostic={{
		saved: "answer", code: "AUTH", reason: "invalid_api_key", status: 401, stage: "reply", at: 1000,
		provider: "https://private.invalid", model: "deepseek-flash",
	}} /></LanguageProvider>);
	assert.equal(host.querySelector("details")?.hasAttribute("open"), false);
	assert.equal(copy().closest("details"), null);
	assert.equal(copy().textContent, "复制详情");
	const retry = host.querySelector<HTMLButtonElement>('[data-testid="retry-answer-reply"]')!;
	assert.equal(retry.textContent, "重试回复");
	assert.equal(retry.closest("details"), null);
	assert.equal(retry.type, "button");
	await f.click(retry);
	assert.equal(retries, 1);
	assert.equal(writes.length, 0);
	await f.click(copy());
	assert.equal(retries, 1);
	assert.equal(copy().textContent, "已复制");
	assert.match(writes[0]!, /401[\s\S]*AUTH \/ invalid_api_key[\s\S]*deepseek-flash/);
	assert.doesNotMatch(writes[0]! + host.textContent, /private\.invalid/);
	assert.match(host.querySelector("dl")!.className, /overflow-y-auto/);

	const message = "Upload failed\n" + "extra context\n".repeat(50) + "last line";
	await f.render(<LanguageProvider key="en" initial="en"><DshMessageError message={JSON.stringify({
		error: { message, code: "INVALID_RESPONSE" }, request: { text: "hidden test input" },
	})} /></LanguageProvider>);
	assert.equal(copy().textContent, "Copy details");
	assert.equal(host.querySelector("details")?.hasAttribute("open"), false);
	assert.match(host.querySelector("pre")!.className, /max-h-.*overflow-y-auto/);
	assert.doesNotMatch(host.querySelector("[role=alert]")!.textContent!, /last line/);
	assert.doesNotMatch(host.textContent!, /hidden test input/);
	await f.click(copy());
	assert.deepEqual(writes, [writes[0], "INVALID_RESPONSE\n" + message]);
});

test("a refused clipboard offers the same selectable text and leaves newer input focus alone", async t => {
	const f = await mountPluginChrome({ activate() {} }, null);
	t.after(f.close);
	let reject!: () => void, attempted: string | undefined;
	const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
		clipboard: { writeText(value: string) {
			attempted = value;
			return new Promise<void>((_, fail) => { reject = () => fail(new Error("synthetic clipboard refusal")); });
		} },
	} });
	t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else Reflect.deleteProperty(globalThis, "navigator"); });
	const render = (text: string) => f.render(<><DiagnosticCopy text={text} /><input /></>);
	await render("Network error\nAuthorization: Bearer hidden");
	const button = f.document.querySelector<HTMLButtonElement>('[data-testid="copy-diagnostic"]')!;
	const input = f.document.querySelector("input")!;
	await f.click(button);
	input.focus();
	await act(async () => { reject(); });
	const manual = f.document.querySelector("textarea")!;
	// LinkeDOM does not mirror a textarea's React defaultValue to value.
	assert.equal(manual.defaultValue, attempted);
	assert.doesNotMatch(manual.defaultValue, /hidden/);
	assert.ok(f.document.activeElement === input);
	await f.click(button);
	await render("New diagnostic");
	await act(async () => { reject(); });
	assert.equal(f.document.querySelector("textarea"), null, "an older copy cannot replace new content");
	assert.ok(f.document.activeElement === input);
});
