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
