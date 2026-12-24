import type { DshModelFailure, DshTurnDiagnostic, LessonResult, LessonSpec } from "../core/contracts/dsh-classroom.ts";
import { diagnosticDisplayId, isDshAnswerId } from "../core/dsh-diagnostic.ts";

/** Only fixed strings cross the classroom boundary. Provider errors can include private input. */
export function answerFailure(error: unknown): string {
	const reason = error instanceof Error ? error.message : "";
	if (/question batch|matching graded answer|question is not answerable|classroom question changed|lesson is not active|answer receipt/i.test(reason))
		return "Answer saved. Reopen the lesson to refresh question state.";
	if (/\b429\b|rate.limit/i.test(reason)) return "Answer saved. Model rate limited. Try again later.";
	if (/\b40[13]\b|credential|profile selection unavailable|unauthorized/i.test(reason))
		return "Answer saved. Check model access before continuing.";
	if (/timed? ?out|ECONNRESET|fetch failed|ENOTFOUND|network error/i.test(reason))
		return "Answer saved. Connection interrupted. Check your network and continue.";
	return "Answer saved. Reply incomplete. Send ‘continue’ to resume.";
}

// A worker failure may outlive the request's route bundle. Use the structured
// cause, never parse an arbitrary provider payload into the public notice.
function failureFacts(error: unknown, stage: DshTurnDiagnostic["stage"]): DshModelFailure {
	const message = error instanceof Error ? error.message : "";
	const cause = error instanceof Error ? error.cause as Partial<DshModelFailure> | undefined : undefined;
	const code = cause?.code;
	if (typeof code === "string" && message === "DSH request failed: " + code && /^[A-Z][A-Z0-9_]{1,49}$/.test(code)) {
		const status = cause?.status;
		return {
			code,
			...(stage === "reply" && isDshAnswerId(cause?.retryAnswerId) &&
				typeof cause.at === "number" && Number.isSafeInteger(cause.at) && cause.at > 0 &&
				Number.isFinite(new Date(cause.at).valueOf()) && { retryAnswerId: cause.retryAnswerId, at: cause.at }),
			...(typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 && { status }),
			...(cause?.reason === "invalid_api_key" && { reason: cause.reason }),
		};
	}
	if (stage === "sync") return { code: "REPLY_SYNC" };
	if (stage === "handoff") return { code: "LESSON_HANDOFF" };
	if (/question batch|matching graded answer|question is not answerable|classroom question changed|lesson is not active|answer receipt/i.test(message))
		return { code: "QUESTION_STATE" };
	if (message === "Lesson ended: max-tokens") return { code: "OUTPUT_LIMIT" };
	if (message === "Lesson ended: blocked") return { code: "BLOCKED" };
	const http = message.match(/\b(401|403|429)\b/);
	if (http) return { code: http[1] === "429" ? "RATE_LIMIT" : "AUTH", status: Number(http[1]) };
	if (/credential|profile selection unavailable|unauthorized/i.test(message)) return { code: "AUTH" };
	if (/rate.limit/i.test(message)) return { code: "RATE_LIMIT" };
	if (/timed? ?out/i.test(message)) return { code: "TIMEOUT" };
	if (/ECONNRESET|fetch failed|ENOTFOUND|network error/i.test(message)) return { code: "TRANSPORT" };
	return { code: "UNKNOWN" };
}

export function turnDiagnosticFor(error: unknown, route: LessonSpec["model"],
	saved: DshTurnDiagnostic["saved"], stage: DshTurnDiagnostic["stage"]): DshTurnDiagnostic {
	return { at: Date.now(), ...failureFacts(error, stage), stage, saved,
		provider: diagnosticDisplayId(route.provider), model: diagnosticDisplayId(route.model) };
}

/** A restored failure still belongs to the original route, even when the
 * learner has already selected a replacement. Use the live sanitizers. */
export function recoveredAnswerFailure({ failure, provider, model }: NonNullable<LessonResult["failedAnswer"]>) {
	const error = new Error("DSH request failed: " + failure.code, { cause: failure });
	const diagnostic = turnDiagnosticFor(error, { provider: provider ?? "", model: model ?? "" }, "answer", "reply");
	return { errorText: answerFailure(error), diagnostic };
}
