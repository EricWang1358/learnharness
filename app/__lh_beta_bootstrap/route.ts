export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const name = "/__lh_beta_bootstrap";
const csp = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const open = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>LearnHarness DSH Beta</title>";
const qaPage = open + "<body><a href=\"/chat/new\">Enter classroom</a></body></html>";
const productPage = open + "<body></body></html>";
const notFound = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

/** An inert document for the private native bootstrap only. It neither
 * authorizes nor reads the classroom, profile, model, cookies, or credentials.
 */
export function GET(request: Request): Response {
	try {
		const witness = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("learnharness.private-beta-owned-listener.v1"));
		const ownedListener: unknown = witness?.value;
		if (!witness || witness.configurable || witness.writable || typeof ownedListener !== "function") return notFound();
		const port: unknown = ownedListener();
		if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 ||
			process.env.LH_WINDOWS_PRIVATE_DSH_BETA !== "1" || process.env.NODE_ENV !== "production" ||
			process.env.LH_DESKTOP_SERVER !== "1" || process.env.HOSTNAME !== "127.0.0.1" || process.env.PORT !== String(port) ||
			process.connected !== true || typeof process.send !== "function" || request.method !== "GET") return notFound();
		const host = `127.0.0.1:${port}`;
		if (request.headers.get("host") !== host) return notFound();
		// Next can normalize its Request URL's numeric loopback to localhost.
		// The actual raw Host above must still be the numeric bound origin.
		if (request.url !== `http://${host}${name}` && request.url !== `http://localhost:${port}${name}`) return notFound();
		// The product starts hidden and accepts only the packaged preload's
		// private intent. It never displays or needs a diagnostic link.
		const page = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1" ? productPage : qaPage;
		return new Response(page, { status: 200, headers: {
			"Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp,
			"Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
		} });
	} catch { return notFound(); }
}

export function HEAD(): Response {
	return notFound();
}
