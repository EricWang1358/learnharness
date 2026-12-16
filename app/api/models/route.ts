import { dshPickerModels, pickerCatalog, refreshConnectionCatalog, refreshModelCatalog } from "@/src/server";
import type { ModelCatalogHttpRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
export async function GET() {
	// This response already refreshes its catalog readers. Still publish connection
	// status/authority changes, but don't invalidate the read that requested them.
	if (process.env.LH_DSH_DESKTOP_PROVIDERS !== "1") await refreshConnectionCatalog(undefined, { notifyCatalogReaders: false });
	try { return Response.json(pickerCatalog(await dshPickerModels()), { headers }); }
	catch { return Response.json({ error: "Model catalog unavailable" }, { status: 503, headers }); }
}

/** Only this explicit action may contact pi.dev. The API Proxy guards it. */
export async function POST() {
	let outcome;
	try {
		outcome = await refreshModelCatalog();
		return Response.json({ outcome, catalog: pickerCatalog(await dshPickerModels()) } satisfies ModelCatalogHttpRefreshResponse, { headers });
	}
	catch { return Response.json({ error: "Model catalog refresh failed" }, { status: 502, headers }); }
}
