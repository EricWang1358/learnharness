"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "../ui/button";
import { Hint } from "@/components/ui/hint";
import { useUiText } from "../ui-language";

/** Use only public error fields as input. Remove incidental credentials,
 * service URLs and absolute local paths before display or manual sharing.
 * Keep relative import names, line breaks, HTTP status and model IDs. */
export function safeDiagnosticText(text: string): string {
	return text.replace(/\r\n?/g, "\n")
		.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, "[…]")
		.replace(/\b(?:authorization|cookie|set-cookie|x-learnharness-desktop|(?:[\w-]{1,64}[_-])?(?:api[-_ ]?key|(?:access|refresh)?token|password|secret))["']?\s*[:=]\s*[^\n]*/gi, "[…]")
		.replace(/\b(?:Bearer|Basic)[ \t]+[^\s,;]+|\b(?:sk-|rk-|gh[pousr]_|github_pat_|eyJ)[^\s"']+|\b[a-f0-9]{32,}\b/gi, "[…]")
		.replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[…]")
		.replace(/(?:[A-Za-z]:[\\/]|\\\\|(?<![\p{L}\p{N}_.-])~?\/(?=[^\s/]))[^\n]*/gu, "[…]");
}

export function DiagnosticCopy({ text }: { text: string }) {
	return <CopyTextButton text={safeDiagnosticText(text)} />;
}

/** Accept only public, display-ready text. On failure allow manual selection
 * without moving focus after an asynchronous clipboard response. */
export function CopyTextButton({ text, label, title }: { text: string; label?: string; title?: string }) {
	const t = useUiText();
	const [result, setResult] = useState<{ source: string; copied: boolean }>();
	const attempt = useRef(0);
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => () => {
		attempt.current++;
		window.clearTimeout(timer.current);
	}, [text]);
	const current = result?.source === text ? result : undefined;
	const copy = async () => {
		const id = ++attempt.current;
		window.clearTimeout(timer.current);
		setResult(undefined);
		try {
			await navigator.clipboard.writeText(text);
			if (id !== attempt.current) return;
			setResult({ source: text, copied: true });
			timer.current = window.setTimeout(() => setResult(undefined), 1500);
		} catch {
			if (id === attempt.current) setResult({ source: text, copied: false });
		}
	};
	const Icon = current?.copied ? Check : Copy;
	const button = <Button type="button" data-testid="copy-diagnostic" variant="outline" size={label ? "sm" : "xs"} onClick={copy}>
		<Icon aria-hidden size={13} />{current?.copied ? t("Copied") : label ?? t("Copy details")}
	</Button>;
	return <span className={current?.copied === false && label ? "inline-flex w-full min-w-0 flex-col items-start gap-1" : "inline-flex min-w-0 max-w-full flex-col items-start gap-1"}>
		{title ? <Hint label={title} side="top">{button}</Hint> : button}
		<span role="status" aria-atomic="true" className={current?.copied === false ? "text-xs" : "sr-only"}>
			{current && t(current.copied ? "Copied" : "Select the text to copy it.")}
		</span>
		{current?.copied === false && <textarea readOnly rows={3} aria-label={label ?? t("Error details")}
			className="max-h-24 w-full min-w-0 resize-none select-text overflow-auto overscroll-contain rounded-md border bg-background p-1.5 font-mono text-xs"
			value={text} onFocus={event => event.currentTarget.select()} />}
	</span>;
}
