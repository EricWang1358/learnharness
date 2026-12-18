"use client";

import { useState } from "react";
import { ChevronRight, Copy } from "lucide-react";
import type { DshTurnDiagnostic } from "@/src/core";
import { Button } from "./ui/button";
import { useUiText } from "./ui-language";

// Only app-authored explanations reach the UI and the clipboard. A 429 alone
// does not prove that the account is out of credit.
function guidance({ code, reason, status }: DshTurnDiagnostic): [string, string] {
	if (code === "REPLY_SYNC" || code === "QUESTION_STATE" || code === "LESSON_HANDOFF")
		return ["Lesson state could not be synchronized", "Reopen the lesson and check the latest messages before continuing."];
	if (reason === "invalid_api_key" || code === "INVALID_CREDENTIAL")
		return ["API key rejected", "In Settings → Models, check that the provider URL and API key match, or switch models."];
	if (code === "MISSING_CREDENTIAL" || code === "NO_CREDENTIAL_STORE")
		return ["Model credentials are missing", "In Settings → Models, configure this provider or switch models."];
	if (code === "ACCOUNT_QUOTA" || code === "QUOTA" || status === 402)
		return ["Model quota exhausted", "Check the provider’s remaining quota and billing, or switch models."];
	if (status === 403)
		return ["Model access denied", "Check that your account can use this model, or switch models."];
	if (status === 401 || code === "AUTH" || code === "ACCOUNT_SIGN_IN_REQUIRED" || code === "ACCOUNT_TOKEN_INVALID")
		return ["Model authentication failed", "Sign in again or check the provider credentials in Settings → Models."];
	if (code === "CONTEXT_WINDOW_EXCEEDED" || code === "IMAGE_OFFLOAD_REQUIRED" || status === 413)
		return ["Input is too large", "Shorten the conversation, reduce attachments, or use a model with a larger context window."];
	if (code === "OUTPUT_LIMIT")
		return ["The model reached its output limit", "Ask for a shorter reply or continue in smaller steps."];
	if (code === "RATE_LIMIT" || status === 429)
		return ["The provider is limiting requests", "Wait a moment before continuing, or switch models."];
	if (code === "TIMEOUT" || status === 408 || status === 504)
		return ["The model request timed out", "Check your connection and the provider’s status before continuing."];
	if (code === "TRANSPORT" || code === "STREAM_CLOSED")
		return ["Model connection interrupted", "Check your connection and the provider’s status before continuing."];
	if (code === "SERVER" || (status !== undefined && status >= 500))
		return ["Model service unavailable", "Try again later or switch to an available provider."];
	if (code === "UNKNOWN_MODEL" || code === "MODEL_UNSUPPORTED" || code === "NO_ADAPTER" || status === 404)
		return ["Model or endpoint not found", "Check the service URL and model ID in Settings → Models."];
	if (code === "CONTENT_REFUSED" || code === "BLOCKED")
		return ["The request was declined", "Review your request and the provider’s content policy."];
	if (code === "INVALID_TOOL_ARGUMENTS")
		return ["The model returned invalid tool arguments", "Ask the model to try the step again or select another model."];
	if (["INVALID_RESPONSE", "MALFORMED_RESPONSE", "EMPTY_RESPONSE"].includes(code))
		return ["No usable model response", "Check the provider protocol in Settings → Models, or switch models."];
	if (code.startsWith("UNSUPPORTED_") || code.startsWith("INVALID_") || status === 400 || status === 422)
		return ["Model request rejected", "Check the model, protocol and thinking level in Settings → Models."];
	return ["Reply incomplete", "No specific cause was reported. Check the lesson and model settings before continuing."];
}

const savedText = {
	message: "Message saved", answer: "Answer saved", request: "Request saved", handoff: "Previous step saved",
};
const stageText = { reply: "Generating reply", sync: "Synchronizing reply", handoff: "Starting the teaching step" };

export function DshTurnError({ diagnostic }: { diagnostic: DshTurnDiagnostic }) {
	const t = useUiText();
	const [copyStatus, setCopyStatus] = useState("");
	const [title, action] = guidance(diagnostic).map(t);
	const { code, status, reason, provider, model, at, stage, saved } = diagnostic;
	const savedLabel = t(savedText[saved]);
	const time = new Date(at);
	const fields = [
		[t("Failed step"), t(stageText[stage])],
		[t("HTTP status"), status === undefined ? t("Not reported") : String(status)],
		[t("Error code"), reason ? code + " / " + reason : code],
		[t("Provider"), provider ?? t("Not reported")],
		[t("Model"), model ?? t("Not reported")],
		[t("Failure time"), time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" })],
		[t("Save status"), savedLabel],
	];
	async function copy() {
		try {
			await navigator.clipboard.writeText([title, action, ...fields.map(row => row.join("  "))].join("\n"));
			setCopyStatus("Copied");
		} catch { setCopyStatus("Select the text to copy it."); }
	}
	return <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]" data-testid="dsh-turn-error">
		<div role="alert" className="space-y-1">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<strong className="font-semibold">{title}</strong>
				{status !== undefined && <span className="rounded border border-current/25 px-1.5 font-mono text-xs">HTTP {status}</span>}
				<span className="text-xs text-muted-foreground">{savedLabel}</span>
			</div>
			<p>{action}</p>
		</div>
		<details className="group/diagnostic pt-0.5">
			<summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded text-xs font-medium focus-visible:outline-2">
				<ChevronRight size={14} aria-hidden className="group-open/diagnostic:rotate-90" />{t("Error details")}
			</summary>
			<dl className="my-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-current/15 pt-2 text-xs">
				{fields.map(([label, value]) => <div className="contents" key={label}>
					<dt className="text-muted-foreground">{label}</dt>
					<dd className="select-text font-mono" suppressHydrationWarning>{value}</dd>
				</div>)}
			</dl>
			<div className="flex flex-wrap items-center gap-2">
				<Button type="button" size="xs" variant="outline" onClick={copy}><Copy aria-hidden size={13}/>{t("Copy details")}</Button>
				<span role="status" className="text-xs">{t(copyStatus)}</span>
			</div>
		</details>
	</div>;
}
