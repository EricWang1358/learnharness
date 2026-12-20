/** Same-origin, build-time downloads. Never insert the editor markup in the
 * classroom document or accept a path from an imported pack. */
const tools = {
	plugin: { url: "/learnh-phone/plugin.json", name: /^dsh-go-learnh-\d+\.\d+\.\d+\.tgz$/ },
	editor: { url: "/learnh-phone/editor.json", name: /^LearnH-editor\.html$/ },
	player: { url: "/learnh-phone/player.json", name: /^LearnH-practice\.html$/ },
};
export type MobileTool = keyof typeof tools;

export async function unpackMobileTool(kind: MobileTool, raw: unknown) {
	const { name, sha256, data } = (raw ?? {}) as Record<string, unknown>;
	const validName = tools[kind].name;
	if (typeof name !== "string" || !validName.test(name) || typeof data !== "string" ||
		!data.length || data.length > 2_000_000 || typeof sha256 !== "string") throw new Error("Invalid phone asset");
	const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
	const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	if (Array.from(sum, c => c.toString(16).padStart(2, "0")).join("") !== sha256)
		throw new Error("Incomplete phone asset");
	return { name, bytes };
}

export async function readMobileTool(kind: MobileTool, signal: AbortSignal) {
	const response = await fetch(tools[kind].url, {
		mode: "same-origin", cache: "no-store", redirect: "error", signal,
	});
	if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))
		throw new Error("Phone asset unavailable");
	return unpackMobileTool(kind, await response.json());
}
