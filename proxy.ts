import { NextResponse, type NextRequest } from "next/server";
import {
	apiRequestRefusal, PRIVATE_DSH_BETA_REFUSAL, privateDshBetaPageAllowed, privateDshBetaRequested,
	privateDshBetaRequestAuthorized,
} from "./src/server/desktop-access.ts";

const refuse = (error: string) => NextResponse.json(
	{ error }, { status: 403, headers: { "Cache-Control": "no-store" } },
);

/** Protects API methods, including SSE and spending/settings routes. The one
 * streamed document route enforces the identical all-method request policy
 * inside its handler, avoiding Next's silently truncated Proxy body clone.
 * In beta the private pages and their Flight requests require the same proof. */
export function proxy(request: NextRequest) {
	const path = request.nextUrl.pathname;
	const api = path === "/api" || path.startsWith("/api/");
	if (api) {
		const refusal = apiRequestRefusal(request);
		return refusal ? refuse(refusal) : NextResponse.next();
	}
	if (!privateDshBetaRequested()) return NextResponse.next();
	if (!privateDshBetaPageAllowed(request) || !privateDshBetaRequestAuthorized(request)) {
		return refuse(PRIVATE_DSH_BETA_REFUSAL);
	}
	const response = NextResponse.next();
	response.headers.set("Cache-Control", "private, no-store");
	return response;
}

export const config = {
	// Keep /api itself covered; exempt only the exact streamed endpoint, not
	// the documents subtree or other plugin routes. New page matchers are
	// no-ops outside beta; /settings and /plugins are not admitted in beta.
	matcher: [
		"/api", "/api/((?!plugins/[^/]+/documents/markdown/?$).*)",
		"/", "/chat/:path*", "/settings/:path*", "/plugins/:path*",
	],
};
