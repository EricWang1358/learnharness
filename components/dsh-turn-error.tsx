"use client";

import { ChevronRight, RotateCcw } from "lucide-react";
import { diagnosticDisplayId, DSH_RETRY_IMAGE_WARNING, type DshTurnDiagnostic } from "@/src/core";
import { DiagnosticCopy, safeDiagnosticText } from "./dsh/diagnostic-copy";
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

const detailClass = "my-2 max-h-[min(22dvh,10rem)] select-text overflow-y-auto overscroll-contain border-t border-current/15 py-2 text-xs [overflow-wrap:anywhere]";

function DetailSummary() {
	const t = useUiText();
	return <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded text-xs font-medium focus-visible:ring-2 focus-visible:ring-ring">
		<ChevronRight size={14} aria-hidden className="group-open/diagnostic:rotate-90" />{t("Error details")}
	</summary>;
}

// A rejected API request can reach this legacy branch as a serialized
// envelope. Show its public explanation, never copied request data.
function publicMessage(message: string): string {
	if (!message.trimStart().startsWith("{")) return message;
	try {
		const body = JSON.parse(message);
		const error = body.error && typeof body.error === "object" ? body.error : body;
		const explanation = typeof body.error === "string" ? body.error : error.message;
		return [diagnosticDisplayId(error.code), typeof explanation === "string" && explanation]
			.filter(Boolean).join("\n") || "DSH could not complete this turn.";
	} catch { return message; }
}

/** Legacy turns and transport failures may only supply a message. Keep
 * the alert small even when a server returns many lines of text. */
export function DshMessageError({ message }: { message: string }) {
	const t = useUiText();
	const description = publicMessage(message);
	const appMessage = description.startsWith("Answer saved.") || description.endsWith("Your input has been kept.") || description === "DSH could not complete this turn.";
	const text = safeDiagnosticText(appMessage ? t(description) : description).trim();
	const details = text.includes("\n") || text.length > 100;
	return <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]" data-testid="dsh-message-error">
		<div className="flex flex-wrap items-start justify-between gap-2">
			<div role="alert" className="min-w-0 flex-1 basis-40 select-text">
				<strong>{t("Something went wrong:")}</strong>{" "}
				{details ? <span className="line-clamp-2">{text.split("\n", 1)[0]}</span> : text}
			</div>
			<DiagnosticCopy text={text} />
		</div>
		{details && <details className="group/diagnostic pt-0.5">
			<DetailSummary />
			<pre tabIndex={0} className={detailClass + " whitespace-pre-wrap font-mono"}>{text}</pre>
		</details>}
	</div>;
}

export function DshTurnError({ diagnostic, onRetry, retryError }: {
	diagnostic: DshTurnDiagnostic;
	onRetry?: () => void;
	retryError?: string;
}) {
	const t = useUiText();
	const [title, action] = guidance(diagnostic).map(t);
	const { code, status, reason, provider, model, at, stage, saved } = diagnostic;
	const savedLabel = t(savedText[saved]);
	const time = new Date(at);
	const fields = [
		[t("Failed step"), t(stageText[stage])],
		[t("HTTP status"), status === undefined ? t("Not reported") : String(status)],
		[t("Error code"), reason ? code + " / " + reason : code],
		[t("Provider"), diagnosticDisplayId(provider) ?? t("Not reported")],
		[t("Model"), diagnosticDisplayId(model) ?? t("Not reported")],
		[t("Failure time"), time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" })],
		[t("Save status"), savedLabel],
	];
	return <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]" data-testid="dsh-turn-error">
		<div className="flex flex-wrap items-start justify-between gap-2">
			<div role="alert" className="min-w-0 flex-1 basis-40 select-text space-y-1">
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
					<strong className="font-semibold">{title}</strong>
					{status !== undefined && <span className="rounded border border-current/25 px-1.5 font-mono text-xs">HTTP {status}</span>}
					<span className="text-xs text-muted-foreground">{savedLabel}</span>
				</div>
				<p>{action}</p>
				{retryError && <p>{t(retryError === DSH_RETRY_IMAGE_WARNING
					? retryError : "Could not start the retry. Check the selected model and connection.")}</p>}
			</div>
			<div className="flex min-w-0 flex-wrap items-start gap-2">
				{onRetry && <Button type="button" size="xs" data-testid="retry-answer-reply" onClick={onRetry}>
					<RotateCcw aria-hidden size={13} />{t("Retry reply")}
				</Button>}
				<DiagnosticCopy text={[title, action, ...fields.map(row => row.join("  "))].join("\n")} />
			</div>
		</div>
		<details className="group/diagnostic pt-0.5">
			<DetailSummary />
			<dl tabIndex={0} className={detailClass + " grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1"}>
				{fields.map(([label, value]) => <div className="contents" key={label}>
					<dt className="text-muted-foreground">{label}</dt>
					<dd className="select-text font-mono" suppressHydrationWarning>{value}</dd>
				</div>)}
			</dl>
		</details>
	</div>;
}
