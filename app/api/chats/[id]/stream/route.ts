/**
 * THE REATTACH STREAM (background-turn runner wave, owner ruling
 * 2026-09-25) — and, since CONNECTION DIET B (owner, 2026-10-10), THE
 * turn wire, period: POST /api/chat acknowledges and closes, so the
 * submitter too attaches here. One SSE stream per chat: a running turn →
 * subscribe to the live turn object: FULL replay of the event log, then
 * live chunks until settle ([DONE]). No running turn → the cheap terminal
 * ({"type":"turn-settled"} + [DONE]): the client refetches the record.
 * A retained settlement-failure notice precedes that terminal when a
 * reply could not be saved before the submitter attached.
 *
 * 404 mirrors the POST handler's unknown-chat. Framework route is a thin
 * wrapper over the server barrel (the import law); tests drive the seams
 * (turn-runs + ui-stream) directly.
 */
import { getChat, runningTurn, piTurnResponse, settledTurnResponse } from "@/src/server";

import { privateDshBetaRequested, privateDshBetaRequestAuthorized } from "@/src/server";
import { privateDshBetaApiMatches, privateDshBetaDenied, privateDshBetaHasCourseId, privateDshBetaOwnsCourse, privateDshBetaUnknownCourse } from "@/src/server";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const beta = privateDshBetaRequested();
	if (beta && !privateDshBetaRequestAuthorized(req)) return privateDshBetaDenied();
	const { id } = await ctx.params;
	if (beta && !privateDshBetaApiMatches(req, "stream", id)) return privateDshBetaDenied();
	if (beta && !privateDshBetaHasCourseId(id)) return privateDshBetaUnknownCourse();
	const record = getChat(id);
	if (beta && !privateDshBetaOwnsCourse(record)) return privateDshBetaUnknownCourse();
	if (!record) return Response.json({ error: "Unknown chat" }, { status: 404 });
	const handle = runningTurn(id);
	if (!handle) return settledTurnResponse(id);
	return piTurnResponse(handle);
}
