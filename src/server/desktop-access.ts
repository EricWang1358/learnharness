import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { privateDshBetaApiAllowed } from "./private-dsh-beta-routes.ts";

type Environment = Record<string, string | undefined>;

export const PRIVATE_DSH_BETA_REFUSAL = "Private DSH beta access requires the trusted classroom window.";
const CAPABILITY_HEADER = "x-learnharness-desktop";
const HEX_CAPABILITY = /^[0-9a-f]{64}$/u;
const CHAT_PAGE = /^\/chat\/chat_[0-9a-z]{1,16}_[0-9a-f]{8}$/u;

/** Child launch intent only. It grants no request authority. */
export function privateDshBetaRequested(env: Environment = process.env): boolean {
	return env.LH_WINDOWS_PRIVATE_DSH_BETA === "1";
}

/** The owning IPC child and exact raw Host/Origin on the current request,
 * not renderer hints, forwarded headers, or ambient browser storage. */
function privateDshBetaTransportPort(headers: Pick<Headers, "get">, env: Environment): string | undefined {
	const port = env.PORT;
	const secret = env.LH_DESKTOP_API_SECRET;
	if (!privateDshBetaRequested(env) || env.NODE_ENV !== "production" || env.LH_DESKTOP_SERVER !== "1" ||
		env.LH_TAURI_SERVICE_BRIDGE === "1" || env.HOSTNAME !== "127.0.0.1" ||
		typeof process.send !== "function" || process.connected !== true ||
		!port || !/^[1-9][0-9]{0,4}$/u.test(port) || Number(port) > 65_535 ||
		!secret || !HEX_CAPABILITY.test(secret)) return;
	const supplied = headers.get(CAPABILITY_HEADER);
	if (!supplied || !HEX_CAPABILITY.test(supplied)) return;
	const host = "127.0.0.1:" + port;
	const origin = headers.get("origin");
	const site = headers.get("sec-fetch-site");
	if (headers.get("host") !== host || (origin !== null && origin !== "http://" + host) ||
		(site !== null && site !== "same-origin")) return;
	if (timingSafeEqual(Buffer.from(supplied, "ascii"), Buffer.from(secret, "ascii"))) return port;
}

/** Server Components recheck their own incoming request's raw transport
 * before looking up the course. This does not authorize an API or record. */
export function privateDshBetaPageTransportAuthorized(
	headers: Pick<Headers, "get">, env: Environment = process.env,
): boolean {
	return privateDshBetaTransportPort(headers, env) !== undefined;
}

/** Verify transport and the per-launch capability, not the route or record. */
export function privateDshBetaRequestAuthorized(request: Request, env: Environment = process.env): boolean {
	const port = privateDshBetaTransportPort(request.headers, env);
	if (!port) return false;
	try {
		const url = new URL(request.url);
		// NextRequest/NextURL normalize loopback literals to "localhost" internally.
		// This compatibility does not apply to the actual Host or Origin headers.
		return url.protocol === "http:" && url.port === port &&
			(url.hostname === "127.0.0.1" || url.hostname === "localhost") && !url.username && !url.password && !url.hash;
	} catch { return false; }
}

/** HTML and Flight address the same GET routes. Next can remove its Flight
 * headers before Proxy; none of the query parameters are access evidence. */
export function privateDshBetaPageAllowed(request: Request): boolean {
	if (request.method !== "GET") return false;
	try {
		const url = new URL(request.url);
		const chat = CHAT_PAGE.test(url.pathname);
		if (!chat && url.pathname !== "/" && url.pathname !== "/chat/new") return false;
		const seen = new Set<string>();
		for (const [key, value] of url.searchParams) {
			if (seen.has(key) || (key === "_rsc" ? !/^[A-Za-z0-9_-]{1,128}$/u.test(value) : key !== "prompt" || !chat)) {
				return false;
			}
			seen.add(key);
		}
		return true;
	} catch { return false; }
}

/** Browser-only mode: `next dev` / `next start` without the desktop shell's
 * per-launch secret. */
export function browserOnlyMode(env: Record<string, string | undefined> = process.env): boolean {
	return !privateDshBetaRequested(env) && env.LH_DESKTOP_SERVER !== "1" && !env.LH_DESKTOP_API_SECRET;
}

/** Per-launch desktop HTTP capability. This is not an OS-user malware
 * boundary and is not an OAuth credential. Browser-only mode is checked by
 * browserAPIRefusal instead. */
export function desktopAPIAuthorized(
	headers: Headers,
	env: Record<string, string | undefined> = process.env,
): boolean {
	// The Header-only helper cannot prove beta IPC, origin, or route policy.
	if (privateDshBetaRequested(env)) return false;
	const expected = env.LH_DESKTOP_API_SECRET;
	if (browserOnlyMode(env)) return true;
	if (!expected || expected.length < 64) return false;
	const supplied = headers.get("x-learnharness-desktop");
	if (!supplied) return false;
	const actual = Buffer.from(supplied);
	const wanted = Buffer.from(expected);
	return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/** Same-origin browser controls, not user authentication. Web/dev deliberately
 * retains the existing shared-server/API-key trust model. Never trust forwarded
 * origins or add CORS grants here. A public deployment needs its own access gate. */
export function subscriptionRequestOrigin(request: Request): string | undefined {
	try {
		const url = new URL(request.url);
		const host = request.headers.get("host") ?? url.host;
		const addressed = new URL(`${url.protocol}//${host}`);
		if (!["http:", "https:"].includes(addressed.protocol) || addressed.username || addressed.password || addressed.pathname !== "/" || addressed.search || addressed.hash) return;
		return addressed.origin;
	} catch { return; }
}

/** DNS rebinding needs an attacker-owned DNS name, so localhost names and IP
 * literals are always safe. Any other name must be listed in LH_ALLOWED_HOSTS
 * (comma-separated, case-insensitive, port ignored). */
export function browserHostAllowed(host: string | null, env: Record<string, string | undefined> = process.env): boolean {
	if (!host) return false;
	let hostname: string;
	try {
		hostname = new URL(`http://${host}`).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
	if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return true;
	const allowed = (env.LH_ALLOWED_HOSTS ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
	return allowed.includes(hostname);
}

/** Shared by Proxy and the streamed document route that deliberately bypasses
 * Proxy's truncated body clone. Check before any route-specific work. */
export function apiRequestRefusal(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
	if (privateDshBetaRequested(env)) {
		// These exact classroom routes repeat transport and owner admission.
		// The shared streamed-document exception is not on the beta table.
		return privateDshBetaRequestAuthorized(request, env) && privateDshBetaApiAllowed(request, env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1")
			? undefined : PRIVATE_DSH_BETA_REFUSAL;
	}
	if (browserOnlyMode(env)) return browserAPIRefusal(request, env);
	if (!desktopAPIAuthorized(request.headers, env)) return "Desktop API access requires the trusted LearnHarness window.";
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Browser-only API gate: a Host check against DNS rebinding and a
 * cross-site check on writes. Writes without Origin or Sec-Fetch-Site come
 * from non-browser clients and are allowed. Returns the refusal, if any. */
export function browserAPIRefusal(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
	if (!browserHostAllowed(request.headers.get("host") ?? new URL(request.url).host, env)) {
		return "This host name is not allowed. Use localhost or an IP address, or add the name to LH_ALLOWED_HOSTS.";
	}
	if (READ_METHODS.has(request.method.toUpperCase())) return;
	const site = request.headers.get("sec-fetch-site");
	const origin = request.headers.get("origin");
	if ((site !== null && site !== "same-origin") || (origin !== null && origin !== subscriptionRequestOrigin(request))) {
		return "Cross-site requests to the LearnHarness API are not allowed.";
	}
}
