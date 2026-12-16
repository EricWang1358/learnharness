import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { PATHS, SETTINGS_FILE } from "../../config.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";

const courseId = /^chat_[0-9a-z]{1,16}_[0-9a-f]{8}$/;
const ownerName = /^(chat_[0-9a-z]{1,16}_[0-9a-f]{8})\.[0-9]{1,15}\.owner$/;
// The Electron launcher owns this profile contract. The server can check
// its marker in the exact slot but does not substitute for native ACL proof.
const qaProfile = {
	name: "LearnHarness DSH Beta",
	marker: ".learnharness-dsh-private-beta-v1",
	bytes: Buffer.from("windows-private-dsh-beta-v1\n"),
};
const productProfile = {
	name: "LearnHarness DSH Private Beta",
	marker: ".learnharness-dsh-private-beta-product-profile-v1",
	bytes: Buffer.from("learnharness-dsh-private-beta-product-profile-v1\n"),
};

function nativeBetaProfileContract() {
	const mode = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE;
	if (mode === undefined) return qaProfile;
	// The product launcher alone sets this after native OS/ACL checks. A
	// profile name/marker remains a consistency check, never authorization.
	if (mode !== "product-v1" || process.platform !== "win32" || process.arch !== "x64" ||
		process.env.NODE_ENV !== "production" || process.env.LH_WINDOWS_PRIVATE_DSH_BETA !== "1" ||
		process.env.LH_DESKTOP_SERVER !== "1" || process.env.LH_TAURI_SERVICE_BRIDGE !== undefined ||
		typeof process.send !== "function" || !process.connected) return;
	return productProfile;
}

type CourseIdentity = Pick<ChatRecord, "id" | "createdAt" | "kind">;

export { privateDshBetaApiAllowed, privateDshBetaApiMatches } from "./private-dsh-beta-routes.ts";

export function privateDshBetaDenied(): Response {
	return Response.json({ error: "Private DSH beta access is not available." }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

export function privateDshBetaUnknownCourse(): Response {
	return Response.json({ error: "Unknown chat" }, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export function privateDshBetaUnavailable(): Response {
	return Response.json({ error: "DSH classroom is unavailable." }, { status: 503, headers: { "Cache-Control": "no-store" } });
}

function canonicalStoragePath(path: string, directory: boolean, missing = false): boolean {
	const stat = lstatSync(/* turbopackIgnore: true */ path, { throwIfNoEntry: false });
	if (!stat) return missing;
	return (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
		!relative(path, realpathSync.native(/* turbopackIgnore: true */ path));
}

/** Require the exact distinct profile contract supplied by the trusted
 * launcher. Never use the repository fallback or create profile roots here. */
function profileData(): string | undefined {
	const supplied = process.env.LH_DATA_DIR;
	const auth = process.env.LH_AUTH_FILE;
	if (!supplied || !auth || !isAbsolute(supplied) || !isAbsolute(auth) || relative(supplied, PATHS.data) ||
		basename(PATHS.data) !== "data") return;
	const profile = dirname(PATHS.data);
	const contract = nativeBetaProfileContract();
	if (!contract || basename(profile) !== contract.name || relative(auth, join(/* turbopackIgnore: true */ profile, "auth.json"))) return;
	try {
		if (!canonicalStoragePath(profile, true) || !canonicalStoragePath(PATHS.data, true) ||
			!canonicalStoragePath(PATHS.chats, true, true) || !canonicalStoragePath(SETTINGS_FILE, false, true)) return;
		const dsh = join(/* turbopackIgnore: true */ PATHS.data, "dsh");
		if (!canonicalStoragePath(dsh, true, true) ||
			!canonicalStoragePath(join(/* turbopackIgnore: true */ dsh, "home"), true, true) ||
			!canonicalStoragePath(join(/* turbopackIgnore: true */ dsh, "workspace"), true, true)) return;
		const marker = join(/* turbopackIgnore: true */ profile, contract.marker);
		const expected = lstatSync(/* turbopackIgnore: true */ marker);
		if (!expected.isFile() || expected.nlink !== 1 || expected.size !== contract.bytes.length ||
			relative(marker, realpathSync.native(/* turbopackIgnore: true */ marker))) return;
		const handle = openSync(/* turbopackIgnore: true */ marker, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const opened = fstatSync(handle);
			if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== expected.dev || opened.ino !== expected.ino ||
				opened.size !== expected.size) return;
			const bytes = Buffer.alloc(contract.bytes.length);
			if (readSync(handle, bytes, 0, bytes.length, 0) === bytes.length && bytes.equals(contract.bytes)) return PATHS.data;
		} finally { closeSync(handle); }
	} catch { /* No initialized Beta data root. */ }
}

function ownerDirectory(create = false): string | undefined {
	const data = profileData();
	if (!data) return;
	const path = join(/* turbopackIgnore: true */ data, "private-dsh-beta-courses");
	try {
		if (create) {
			try { mkdirSync(/* turbopackIgnore: true */ path, { mode: 0o700 }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return; }
		}
		if (lstatSync(/* turbopackIgnore: true */ path).isDirectory() &&
			!relative(path, realpathSync.native(/* turbopackIgnore: true */ path))) return path;
	} catch { /* No owned ledger. */ }
}

/** The zero-byte marker's basename binds the generated ID to its exact
 * birth, without copying any transcript or adding public record fields. */
function markerName(record: CourseIdentity): string | undefined {
	if (!courseId.test(record.id) || (record.kind !== undefined && record.kind !== "teach")) return;
	const birth = Date.parse(record.createdAt);
	if (!Number.isFinite(birth) || birth < 0 || new Date(birth).toISOString() !== record.createdAt) return;
	return record.id + "." + birth + ".owner";
}

/** Called only after the authenticated Beta create route has made a fresh
 * ordinary record and saved its model pin. The marker is published via an
 * exclusive create with no replace step or readable payload. */
export function markNewPrivateDshBetaCourse(record: ChatRecord): boolean {
	const name = markerName(record);
	if (!name || record.messages.length !== 0) return false;
	const directory = ownerDirectory(true);
	if (!directory) return false;
	try {
		writeFileSync(/* turbopackIgnore: true */ join(/* turbopackIgnore: true */ directory, name), "", {
			flag: "wx", mode: 0o600, flush: true,
		});
		return true;
	} catch { return false; }
}

/** Does not open any file or use historical DSH messages as authority. */
export function privateDshBetaOwnsCourse(record: CourseIdentity | null | undefined): boolean {
	if (!record) return false;
	const name = markerName(record);
	if (!name) return false;
	const directory = ownerDirectory();
	if (!directory) return false;
	try {
		const marker = lstatSync(/* turbopackIgnore: true */ join(/* turbopackIgnore: true */ directory, name));
		return marker.isFile() && marker.size === 0 && marker.nlink === 1;
	} catch { return false; }
}

/** Enumerate only this profile's Beta ledger, not the general chat store. */
export function privateDshBetaCourseIds(): string[] {
	const directory = ownerDirectory();
	if (!directory) return [];
	try {
		const ids = new Set<string>();
		for (const entry of readdirSync(/* turbopackIgnore: true */ directory, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const id = ownerName.exec(entry.name)?.[1];
			if (id && canonicalStoragePath(join(/* turbopackIgnore: true */ PATHS.chats, id + ".json"), false)) ids.add(id);
		}
		return [...ids];
	} catch { return []; }
}

/** Prefilter before opening a specific record; a matching birth marker
 * must also be checked on the loaded record. */
export function privateDshBetaHasCourseId(id: string): boolean {
	return courseId.test(id) && privateDshBetaCourseIds().includes(id);
}

/** An absent worker or bundled Node must not select process.execPath or Pi. */
export function privateDshBetaRuntimePresent(): boolean {
	const dir = process.env.LH_DSH_RUNTIME_DIR;
	const node = process.env.LH_DSH_NODE;
	if (!profileData() || !dir || !node || !isAbsolute(dir) || !isAbsolute(node)) return false;
	const root = resolve(dir);
	if (resolve(node) !== join(/* turbopackIgnore: true */ root, process.platform === "win32" ? "node.exe" : "node")) return false;
	try {
		return lstatSync(/* turbopackIgnore: true */ root).isDirectory() &&
			!relative(root, realpathSync.native(/* turbopackIgnore: true */ root)) &&
			lstatSync(/* turbopackIgnore: true */ node).isFile() &&
			lstatSync(/* turbopackIgnore: true */ join(/* turbopackIgnore: true */ root, "worker.ts")).isFile();
	} catch { return false; }
}
