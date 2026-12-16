// Pure route classification. Proxy imports only this table, never stores or runtime.
const courseRoute = /^\/api\/chats\/(chat_[0-9a-z]{1,16}_[0-9a-f]{8})(\/stream)?$/;

const savedMarkdown = /^\?view=markdown&output=[a-f0-9]{64}$/u;
type BetaApiAction = "list" | "create" | "send" | "course" | "stream" | "markdown" | "model" | "selection";

type ApiTarget = Pick<Request, "url" | "method">;

function apiRoute(request: ApiTarget, product: boolean): { action: BetaApiAction; id?: string } | undefined {
	let url: URL;
	try { url = new URL(request.url); } catch { return; }
	if (url.pathname === "/api/chats" && !url.search) {
		if (request.method === "GET") return { action: "list" };
		if (request.method === "POST") return { action: "create" };
	}
	if (url.pathname === "/api/chat" && !url.search && request.method === "POST") return { action: "send" };
	if (product && url.pathname === "/api/dsh-model" && url.href === url.origin + url.pathname &&
		request.method === "GET") return { action: "model" };
	if (product && url.pathname === "/api/dsh-model/selection" && request.url === url.origin + url.pathname &&
		request.method === "POST") return { action: "selection" };
	const match = courseRoute.exec(url.pathname);
	if (!match || request.method !== "GET" || !match[1]) return;
	if (match[2]) return url.search ? undefined : { action: "stream", id: match[1] };
	if (!url.search || url.search === "?view=stats") return { action: "course", id: match[1] };
	if (savedMarkdown.test(url.search)) return { action: "markdown", id: match[1] };
}

/** Route shape only, not authentication or resource ownership. */
export function privateDshBetaApiAllowed(request: ApiTarget, product = false): boolean {
	return apiRoute(request, product) !== undefined;
}

export function privateDshBetaApiMatches(request: ApiTarget, action: BetaApiAction, id?: string, product = false): boolean {
	const route = apiRoute(request, product);
	return route?.action === action && route.id === id;
}
