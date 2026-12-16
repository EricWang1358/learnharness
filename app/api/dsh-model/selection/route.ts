import { parseProductDshAction } from "@/src/core";
import {
	editPrivateBetaDshDefault, privateDshBetaApiMatches, privateDshBetaDenied, privateDshBetaRequestAuthorized,
	privateDshBetaRuntimePresent, privateDshBetaUnavailable,
} from "@/src/server";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

async function readAction(request: Request) {
	if (!request.body || request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return;
	const reader = request.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let size = 0;
	let text = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return parseProductDshAction(JSON.parse(text + decoder.decode()));
			size += value.byteLength;
			if (size > 2048) {
				void reader.cancel().catch(() => undefined);
				return;
			}
			text += decoder.decode(value, { stream: true });
		}
	} catch { return; }
	finally { reader.releaseLock(); }
}

export async function POST(request: Request) {
	const authorized = () => process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1" &&
		privateDshBetaApiMatches(request, "selection", undefined, true) && privateDshBetaRequestAuthorized(request);
	if (!authorized()) return privateDshBetaDenied();
	const action = await readAction(request);
	if (!action) return Response.json({ error: "Invalid model selection." }, { status: 400, headers });
	if (!authorized() || request.signal.aborted || !privateDshBetaRuntimePresent()) return privateDshBetaUnavailable();
	try {
		const result = await editPrivateBetaDshDefault(action, request.signal);
		if (authorized() && !request.signal.aborted) return Response.json(result, { headers });
	} catch { /* No profile data or provider errors in the response. */ }
	return privateDshBetaUnavailable();
}
