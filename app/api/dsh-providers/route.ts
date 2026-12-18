import type { DshProviderEdit } from "@/src/core";
import { desktopAPIAuthorized, dshProviders } from "@/src/server";

const headers = { "Cache-Control": "no-store" };
function allowed(request: Request) {
	return process.env.LH_DSH_DESKTOP_PROVIDERS === "1" && process.env.LH_DESKTOP_SERVER === "1" &&
		desktopAPIAuthorized(request.headers);
}

export async function GET(request: Request) {
	if (!allowed(request)) return new Response(null, { status: 403 });
	try {
		const query = new URL(request.url).searchParams;
		const api = query.get("api"), id = query.get("model");
		if (api && id) {
			const panel = await dshProviders({ action: "list", lookup: { api, id } });
			return Response.json(panel.discovered?.[0]?.reasoningOffer ?? null, { headers });
		}
		return Response.json(await dshProviders({ action: "list" }), { headers });
	}
	catch { return Response.json({ error: "Could not load DSH providers." }, { status: 503, headers }); }
}

export async function POST(request: Request) {
	if (!allowed(request)) return new Response(null, { status: 403 });
	if (request.headers.get("content-type") !== "application/json" || request.headers.get("x-lh-provider-edit") !== "1") {
		return new Response(null, { status: 415 });
	}
	const body = await request.text();
	if (body.length > 262144) return new Response(null, { status: 413 });
	try {
		const edit = JSON.parse(body) as DshProviderEdit;
		if (!["open", "signin", "signout", "balance", "cancel", "import-preview", "import-selected",
			"preset-view", "preset-default", "preset-save", "preset-delete", "skill-view", "skill-save", "skill-archive"].includes(edit.action) &&
			(!("provider" in edit) || !["discover", "add", "edit", "save", "clear", "remove"].includes(edit.action) ||
			typeof edit.provider !== "string" || !Number.isSafeInteger(edit.revision))) throw new Error();
		return Response.json(await dshProviders(edit), { headers });
	} catch {
		return Response.json({ error: "DSH could not save this change. Refresh and check the provider details." }, { status: 400, headers });
	}
}
