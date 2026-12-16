import { desktopAPIAuthorized, lessonClarifications } from "@/src/server";

function lesson(request: Request) {
	if (!desktopAPIAuthorized(request.headers) || process.env.LH_DESKTOP_SERVER !== "1" ||
		process.env.LH_DSH_DESKTOP_PROVIDERS !== "1") return;
	return new URL(request.url).searchParams.get("chatId");
}

export async function GET(request: Request) {
	const id = lesson(request);
	if (!id) return new Response(null, { status: 403 });
	return Response.json(lessonClarifications()?.clarification(id) ?? null, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
	const id = lesson(request);
	if (!id || request.headers.get("x-lh-clarification") !== "1") return new Response(null, { status: 403 });
	if (request.headers.get("content-type") !== "application/json") return new Response(null, { status: 415 });
	const body = await request.text();
	if (body.length > 65536) return new Response(null, { status: 413 });
	try {
		const { requestId, answers } = JSON.parse(body);
		const accepted = lessonClarifications()?.reply(id, requestId, answers);
		return new Response(null, { status: accepted ? 204 : 409 });
	} catch { return new Response(null, { status: 400 }); }
}
