"use client";

import { useUiText } from "./ui-language";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ManagedMarkdownSelection } from "./session-core";

type Receipt = { id: string; name: string; size: number };
type Preview = { kind: "hidden" | "reading" | "failed" } | { kind: "shown"; text: string; original?: boolean };
const MAX_FILE_BYTES = 32 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/;

async function readUtf8(response: Response, maxBytes: number, signal: AbortSignal) {
	if (!response.ok || !response.body) throw new Error("Markdown output unavailable");
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let text = "";
	let bytes = 0;
	let complete = false;
	try {
		while (true) {
			signal.throwIfAborted();
			const { value, done } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new Error("Markdown output size changed");
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		complete = true;
		return { text, bytes };
	} finally {
		if (!complete) void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

function receiptFrom(text: string): Receipt | undefined {
	const body = JSON.parse(text) as { outputs?: unknown };
	if (!Array.isArray(body?.outputs) || body.outputs.length !== 1) return;
	const item = body.outputs[0] as Partial<Receipt> | undefined;
	if (typeof item?.id !== "string" || !/^[a-f0-9]{64}$/.test(item.id) ||
		typeof item.name !== "string" || !FILE_NAME.test(item.name) ||
		typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > MAX_FILE_BYTES) return;
	return { id: item.id, name: item.name, size: item.size };
}

const localGet = (signal: AbortSignal): RequestInit => ({
	signal, cache: "no-store", credentials: "same-origin", redirect: "error",
});

/** Only mount for an already settled, persisted classroom reply. A new turn
 * or course owns a new viewer with no stale file, preview or request. */
export function DshMarkdownOutput({ chatId, replyId }: { chatId: string; replyId: string }) {
	return <OutputForTurn key={JSON.stringify([chatId, replyId])} chatId={chatId} />;
}

/** Managed Beta displays the committed write inside this classroom. It
 * does not open a filesystem path or a second application. */
export function ClassroomMarkdownOutput({ chatId, replyId, managedDshBeta, managedMarkdown }: {
	chatId: string;
	replyId: string;
	managedDshBeta: boolean;
	managedMarkdown?: ManagedMarkdownSelection;
}) {
	if (!managedDshBeta) return <DshMarkdownOutput chatId={chatId} replyId={replyId} />;
	if (!managedMarkdown || managedMarkdown.replyId !== replyId) return null;
	const { id, name } = managedMarkdown.receipt;
	if (!/^[a-f0-9]{64}$/u.test(id) || !FILE_NAME.test(name)) return null;
	return <ManagedOutputForTurn key={JSON.stringify([chatId, replyId, id])} chatId={chatId} outputId={id} name={name} />;
}

function ManagedOutputForTurn({ chatId, outputId, name }: { chatId: string; outputId: string; name: string }) {
	const uiText = useUiText();
	const endpoint = "/api/chats/" + encodeURIComponent(chatId) + "?view=markdown&output=" + outputId;
	const lifetime = useRef<AbortController | undefined>(undefined);
	const opening = useRef<AbortController | undefined>(undefined);
	const [preview, setPreview] = useState<Preview>({ kind: "hidden" });
	const [copyStatus, setCopyStatus] = useState("");

	useEffect(() => {
		const owner = new AbortController();
		lifetime.current = owner;
		return () => owner.abort();
	}, [endpoint]);

	async function toggle() {
		const owner = lifetime.current;
		if (!owner || owner.signal.aborted) return;
		setCopyStatus("");
		if (opening.current || preview.kind === "shown") {
			opening.current?.abort();
			opening.current = undefined;
			setPreview({ kind: "hidden" });
			return;
		}
		const request = new AbortController();
		opening.current = request;
		const signal = AbortSignal.any([owner.signal, request.signal]);
		setPreview({ kind: "reading" });
		try {
			const response = await fetch(endpoint, localGet(signal));
			if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/markdown") {
				throw new Error("Expected Markdown");
			}
			const { text, bytes } = await readUtf8(response, MAX_FILE_BYTES, signal);
			if (bytes < 1) throw new Error("Missing Markdown");
			const original = response.headers.get("X-LearnHarness-Note") === "original";
			if (!signal.aborted && opening.current === request) setPreview({ kind: "shown", text, original });
		} catch {
			if (!signal.aborted && opening.current === request) setPreview({ kind: "failed" });
		} finally {
			if (opening.current === request) opening.current = undefined;
		}
	}

	async function copy() {
		if (preview.kind !== "shown") return;
		const owner = lifetime.current;
		try {
			await navigator.clipboard.writeText(preview.text);
			if (!owner?.signal.aborted) setCopyStatus("Markdown copied.");
		} catch {
			if (!owner?.signal.aborted) setCopyStatus("Select the text to copy it.");
		}
	}

	const label = preview.kind === "shown" ? "Hide Markdown" : preview.kind === "reading" ? "Cancel preview" : "View Markdown";
	return (
		<section aria-label={uiText("DSH Markdown output")} className="rounded-lg border bg-card px-3 py-2 text-sm">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="min-w-0 break-all font-medium">{name}</span>
				<Button type="button" size="xs" variant="outline" aria-expanded={preview.kind === "shown"} onClick={() => void toggle()}>
					{uiText(label)}
				</Button>
			</div>
			{preview.kind === "shown" && <>
				<p className="mt-1 text-xs text-muted-foreground">{preview.original
					? uiText("Read from the original file. Copy it before continuing or closing this lesson.")
					: uiText("Saved when DSH wrote the note. This is not a live file.")}</p>
				<pre aria-label={uiText("Saved Markdown preview")} className="mt-2 max-h-72 select-text overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-3 text-sm leading-relaxed">{preview.text}</pre>
				<Button className="mt-2" type="button" size="xs" variant="outline" onClick={() => void copy()}>{uiText("Copy Markdown")}</Button>
				{copyStatus && <span className="ml-2 text-xs text-muted-foreground" role="status">{uiText(copyStatus)}</span>}
			</>}
			{preview.kind === "failed" && <p role="status" className="mt-2 text-xs text-muted-foreground">{uiText("This saved Markdown is no longer available.")}</p>}
		</section>
	);
}

function OutputForTurn({ chatId }: { chatId: string }) {
	const uiText = useUiText();
	const endpoint = "/api/chats/" + encodeURIComponent(chatId) + "/dsh-markdown";
	const listLifetime = useRef<AbortController | undefined>(undefined);
	const opening = useRef<AbortController | undefined>(undefined);
	const [receipt, setReceipt] = useState<Receipt>();
	const [preview, setPreview] = useState<Preview>({ kind: "hidden" });

	useEffect(() => {
		const lifetime = new AbortController();
		listLifetime.current = lifetime;
		const { signal } = lifetime;
		void (async () => {
			const reply = await fetch(endpoint, localGet(signal));
			const { text } = await readUtf8(reply, 2048, signal);
			if (!signal.aborted) setReceipt(receiptFrom(text));
		})().catch(() => { /* A missing, refused or unavailable output has no card. */ });
		return () => lifetime.abort();
	}, [endpoint]);

	async function toggle() {
		const lifetime = listLifetime.current;
		if (!lifetime || lifetime.signal.aborted || !receipt) return;
		if (opening.current || preview.kind === "shown") {
			opening.current?.abort();
			opening.current = undefined;
			setPreview({ kind: "hidden" });
			return;
		}
		const request = new AbortController();
		opening.current = request;
		const signal = AbortSignal.any([lifetime.signal, request.signal]);
		setPreview({ kind: "reading" });
		try {
			const response = await fetch(endpoint + "?" + new URLSearchParams({ output: receipt.id }), localGet(signal));
			if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/markdown") {
				throw new Error("Expected Markdown");
			}
			const { text, bytes } = await readUtf8(response, receipt.size, signal);
			if (bytes !== receipt.size) throw new Error("Markdown output size changed");
			if (!signal.aborted && opening.current === request) setPreview({ kind: "shown", text });
		} catch {
			if (!signal.aborted && opening.current === request) setPreview({ kind: "failed" });
		} finally {
			if (opening.current === request) opening.current = undefined;
		}
	}

	if (!receipt) return null;
	const label = preview.kind === "shown" ? "Hide Markdown" : preview.kind === "reading" ? "Cancel preview" : "View Markdown";
	return (
		<section aria-label={uiText("DSH Markdown output")} className="rounded-lg border bg-card px-3 py-2 text-sm">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="min-w-0 break-all font-medium">{receipt.name}</span>
				<Button type="button" size="xs" variant="outline" aria-expanded={preview.kind === "shown"} onClick={() => void toggle()}>
					{uiText(label)}
				</Button>
			</div>
			{preview.kind === "shown" && (
				<pre aria-label={uiText("Markdown preview")} className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 text-xs">{preview.text}</pre>
			)}
			{preview.kind === "failed" && <p role="status" className="mt-2 text-xs text-muted-foreground">{uiText("This Markdown file is no longer available.")}</p>}
		</section>
	);
}
