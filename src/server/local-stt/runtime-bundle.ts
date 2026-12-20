import { execFile } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { LocalSttModelFile } from "./model.ts";

/** Only the compiled-in manifest can specify an executable or download URL. */
export interface RuntimeBundle {
	folder: string;
	url: string;
	archive: LocalSttModelFile;
	files: readonly LocalSttModelFile[];
}

/** Resume a broken multi-GB transfer at the exact next byte. Keep the
 * full-file checksum in the caller and never concatenate a new HTTP 200. */
export async function* readAsset(request: typeof fetch, url: string, size: number, signal: AbortSignal) {
	let offset = 0;
	let failures = 0;
	while (offset < size) {
		signal.throwIfAborted();
		const last = Math.min(size, offset + 32 * 1024 * 1024) - 1;
		let response: Response | undefined;
		try {
			response = await request(url, { signal, redirect: "follow", headers: { Range: "bytes=" + offset + "-" + last, "Accept-Encoding": "identity" } });
			if (!response.ok || !response.body) throw new Error("Download failed: HTTP " + response.status);
			const partial = response.status === 206;
			const range = response.headers.get("content-range");
			if (partial ? range !== "bytes " + offset + "-" + last + "/" + size : offset !== 0 || response.status !== 200) {
				throw new Error("Unexpected model download range");
			}
			const end = partial ? last + 1 : size;
			for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
				if (offset + chunk.length > end) throw new Error("Model download exceeded range");
				offset += chunk.length;
				yield chunk;
			}
			if (offset !== end) throw new Error("Model download ended early");
			failures = 0;
		} catch (error) {
			await response?.body?.cancel().catch(() => {});
			signal.throwIfAborted();
			if (++failures > 3 || offset >= size || (response && ![200, 206, 408, 429].includes(response.status) && response.status < 500)) throw error;
			await delay(350 * failures, undefined, { signal });
		}
	}
}

export function matchesBundle(root: string, bundle: RuntimeBundle) {
	const dir = path.join(root, bundle.folder);
	return fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === bundle.files.length &&
		bundle.files.every(file => {
			const stat = fs.lstatSync(path.join(dir, file.name));
			return stat.isFile() && stat.size === file.size;
		});
}

/** The zip is pinned and verified before extraction. Keep the unpacked
 * binaries in staging until every file has also matched its own digest. */
export async function unpackRuntime(root: string, bundle: RuntimeBundle, signal: AbortSignal) {
	const zip = path.join(root, bundle.archive.name);
	const tar = path.join(/* turbopackIgnore: true */ process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
	try {
		await promisify(execFile)(tar, ["-xf", zip, "-C", root], { windowsHide: true, signal });
	} catch {
		signal.throwIfAborted();
		throw new Error("Unable to extract the CUDA runtime with Windows tar.exe");
	}
	await fs.promises.unlink(zip);
	if (!matchesBundle(root, bundle)) throw new Error("Incomplete CUDA runtime");
	for (const file of bundle.files) {
		const hash = createHash("sha256");
		for await (const chunk of fs.createReadStream(path.join(root, bundle.folder, file.name), { signal })) hash.update(chunk);
		if (hash.digest("hex") !== file.sha256) throw new Error("CUDA runtime integrity check failed");
	}
}
