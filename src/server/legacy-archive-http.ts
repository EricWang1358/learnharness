import { basename, dirname, isAbsolute, join, normalize, relative, toNamespacedPath } from "node:path";
import { apiRequestRefusal } from "./desktop-access.ts";
import { readLegacyFirstRunArchive, type LegacyReadOnlyArchive } from "./legacy-first-run-import.ts";

const headers = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
	"Cross-Origin-Resource-Policy": "same-origin",
};
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });
const pageSize = 12;
const textPageSize = 6;
const textChunk = 4_096;
const safeId = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{1,200}$/u;

type Query = { view: "lessons" | "notes"; offset: number } |
	{ view: "transcript" | "progress"; offset: number; id: string };
type Lesson = LegacyReadOnlyArchive["payload"]["lessons"][number];

function routeQuery(search: URLSearchParams): Query | undefined {
	const entries = [...search];
	const allowed = new Set(["view", "offset", "id"]);
	if (entries.length > 3 || new Set(entries.map(([key]) => key)).size !== entries.length ||
		entries.some(([key]) => !allowed.has(key))) return;
	const view = search.get("view") ?? "lessons";
	const raw = search.get("offset") ?? "0";
	if (!/^(0|[1-9][0-9]{0,5})$/.test(raw)) return;
	const offset = Number(raw);
	const id = search.get("id");
	if ((view === "lessons" || view === "notes") && id === null) return { view, offset };
	if ((view === "transcript" || view === "progress") && id !== null && safeId.test(id)) return { view, offset, id };
}

function bridgeProfile(env: NodeJS.ProcessEnv): string | undefined {
	const data = env.LH_DATA_DIR;
	const auth = env.LH_AUTH_FILE;
	if (!data || !auth || !isAbsolute(data) || !isAbsolute(auth) || normalize(data) !== data ||
		normalize(auth) !== auth || basename(data) !== "data") return;
	const profile = dirname(data);
	// Only derive the fixed sibling layout that the bridge validated at
	// startup. This compares paths; it never opens the auth file.
	if (relative(toNamespacedPath(join(profile, "auth.json")), toNamespacedPath(auth)) === "") return profile;
}

function trustedBridge(request: Request, url: URL, env: NodeJS.ProcessEnv): boolean {
	const port = env.PORT;
	const secret = env.LH_DESKTOP_API_SECRET;
	if (env.NODE_ENV !== "production" || env.LH_TAURI_SERVICE_BRIDGE !== "1" || env.LH_DESKTOP_SERVER !== "1" ||
		typeof process.send !== "function" || !process.connected || env.HOSTNAME !== "127.0.0.1" ||
		!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65_535 ||
		!secret || !/^[0-9a-f]{64}$/.test(secret)) return false;
	const host = `127.0.0.1:${port}`;
	const origin = request.headers.get("origin");
	const site = request.headers.get("sec-fetch-site");
	// NextRequest rewrites the internal loopback URL to localhost. Only
	// the server URL may use that spelling; the wire Host and Origin may not.
	return url.protocol === "http:" && (url.host === host || url.host === `localhost:${port}`) &&
		request.headers.get("host") === host &&
		(origin === null || origin === `http://${host}`) && (site === null || site === "same-origin") &&
		!apiRequestRefusal(request, env);
}

function page<T>(rows: Iterable<T>, offset: number, size = pageSize) {
	const selected: T[] = [];
	let index = 0;
	for (const row of rows) {
		if (index++ < offset) continue;
		if (selected.length === size) return { rows: selected, next: offset + size };
		selected.push(row);
	}
	return { rows: selected, next: null };
}

function* transcript(lesson: Lesson) {
	for (const message of lesson.messages) for (const part of message.parts) {
		for (let start = 0; start < part.text.length;) {
			let end = Math.min(start + textChunk, part.text.length);
			// Do not tear an astral Unicode character across response pages.
			const last = part.text.charCodeAt(end - 1);
			if (end < part.text.length && last >= 0xd800 && last <= 0xdbff) end--;
			yield {
				messageId: message.id, partId: part.id, role: message.role, when: message.timestamp,
				start, text: part.text.slice(start, end),
			};
			start = end;
		}
	}
}

function* summaries(lessons: readonly Lesson[]) {
	for (const { id, title, kind, updatedAt } of lessons) yield { id, title, kind, updatedAt };
}

function* noteIndex(notes: LegacyReadOnlyArchive["payload"]["notes"]) {
	for (const { id, label, importedAt } of notes) yield { id, label, importedAt, body: "unavailable" as const };
}

function* progress(lesson: Lesson) {
	for (const marker of lesson.completed) yield {
		kind: marker.kind, messageId: marker.messageId, contentIndex: marker.contentIndex,
		...(marker.kind === "practice-concluded" ? { outcome: marker.outcome } : {}),
	};
}

/** Desktop archive viewing is not the legacy import/skip entry point. */
export function legacyArchiveGet(request: Request): Response {
	if (request.method !== "GET") return reply({ state: "unavailable" }, 405);
	const env = process.env;
	const url = new URL(request.url);
	if (!trustedBridge(request, url, env)) return reply({ state: "unavailable" }, 403);
	const profile = bridgeProfile(env);
	if (!profile) return reply({ state: "unavailable" }, 403);
	if (url.search.length > 512) return reply({ state: "invalid" }, 400);
	const query = routeQuery(url.searchParams);
	if (!query) return reply({ state: "invalid" }, 400);

	try {
		const archive = readLegacyFirstRunArchive(profile);
		if (!archive) return reply({ state: "missing" });
		const { view, offset } = query;
		if (view === "lessons") return reply({ state: "ready", view, ...page(summaries(archive.payload.lessons), offset) });
		if (view === "notes") return reply({ state: "ready", view, ...page(noteIndex(archive.payload.notes), offset) });
		if (!("id" in query)) return reply({ state: "invalid" }, 400);
		const record = archive.payload.lessons.find(row => row.id === query.id);
		if (!record) return reply({ state: "not-found" }, 404);
		const lesson = { id: record.id, title: record.title, kind: record.kind, updatedAt: record.updatedAt };
		return view === "transcript"
			? reply({ state: "ready", view, lesson, ...page(transcript(record), offset, textPageSize) })
			: reply({ state: "ready", view, lesson, ...page(progress(record), offset) });
	} catch {
		// A malformed, redirected or inaccessible artifact is not "missing".
		// Local paths, source identity and manifest digests are never sent.
		return reply({ state: "unavailable" }, 503);
	}
}
