import { productDshModelStatus } from "@/src/core";
import {
	privateDshBetaApiMatches, privateDshBetaDenied, privateDshBetaRequestAuthorized,
	privateDshBetaRuntimePresent, privateDshBetaUnavailable, readPrivateBetaDshDefault,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	if (process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE !== "product-v1" ||
		!privateDshBetaApiMatches(request, "model", undefined, true) ||
		!privateDshBetaRequestAuthorized(request)) return privateDshBetaDenied();
	if (!privateDshBetaRuntimePresent()) return privateDshBetaUnavailable();
	try {
		// The exact owner and the current DSH worker are checked inside
		// this same explicit-default reader used at course creation.
		// A status GET can never start or replace the DSH process.
		const selected = await readPrivateBetaDshDefault("live-only");
		return Response.json(productDshModelStatus(selected), {
			headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
		});
	} catch { return privateDshBetaUnavailable(); }
}
