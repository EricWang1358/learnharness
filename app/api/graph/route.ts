import { classroomDesktop, classroomGraph, courses, desktopAPIAuthorized, graphView, practicePicker } from "@/src/server";

/**
 * The home graph view's data endpoint (W4; vision §1 "Home page") — thin
 * transport: the server entry (src/server/graph.ts) returns nodes, edges,
 * session provenance, and per-session understanding observations.
 */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const params = request && new URL(request.url).searchParams;
	const space = params?.get("space");
	const practice = params?.get("practice") === "1";
	if (classroomDesktop()) {
		if (!desktopAPIAuthorized(request.headers)) return new Response(null, { status: 403 });
		const ids = space ? new Set(Object.entries(courses.read().courses).filter(([,c]) => c.spaceId === space).map(([id]) => id)) : undefined;
		return Response.json(practice ? practicePicker(ids) : classroomGraph(ids), { headers: { "Cache-Control": "no-store" } });
	}
	return Response.json(graphView());
}
