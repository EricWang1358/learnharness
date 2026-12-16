import { classroomDesktop, courses, desktopAPIAuthorized, graphView } from "@/src/server";

/**
 * The home graph view's data endpoint (W4; vision §1 "Home page") — thin
 * transport: the server entry (src/server/graph.ts) returns nodes, edges,
 * session provenance, and per-session understanding observations.
 */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const space = request && new URL(request.url).searchParams.get("space");
	if (space && classroomDesktop()) {
		if (!desktopAPIAuthorized(request.headers)) return new Response(null, { status: 403 });
		const ids = Object.entries(courses.read().courses).filter(([,c]) => c.spaceId === space).map(([id]) => id);
		return Response.json(graphView(new Set(ids)), { headers: { "Cache-Control": "no-store" } });
	}
	return Response.json(graphView());
}
