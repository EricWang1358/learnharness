"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { EXE, SERVER, check, directory, member, hash, validDescriptor } = require("./dsh-quick-files.cjs");
const { cleanup } = require("./dsh-quick-worker.cjs");
const { quickName } = require("./dsh-windows-updates.cjs");
const release = require("../dsh-windows.json");

// No URL or path comes from the renderer or from the optional descriptor.
function ranges(local, descriptor) {
	const wanted = [];
	let offset = 0;
	for (const [i, part] of descriptor.parts.entries()) {
		if (i === 0 || part.content !== local.groups[i - 1]) {
			const last = wanted.at(-1);
			if (last?.end === offset) last.end += part.size;
			else wanted.push({ start: offset, end: offset + part.size });
		}
		offset += part.size;
	}
	return wanted;
}

function offer(local, descriptor) {
	if (!descriptor) return {};
	if (!validDescriptor(descriptor) || !local || local.format !== 1) return { fallback: "DSH_QUICK_INVALID" };
	if (descriptor.runtime !== local.runtime) return { fallback: "DSH_QUICK_RUNTIME" };
	const bytes = ranges(local, descriptor).reduce((sum, r) => sum + r.end - r.start, 0);
	return { quick: true, quickSize: bytes };
}

// A CDN that ignores Range may return the whole *light* asset. Validate
// every section independently, never fall through to an NSIS download.
async function downloadParts(stage, local, info, request, signal, progress) {
	const { version, dshQuick: descriptor } = info;
	const url = release.homepage + "/releases/download/dsh-" + version + "/" + quickName(version);
	const wanted = ranges(local, descriptor);
	let total = offer(local, descriptor).quickSize;
	let transferred = 0;
	const started = Date.now();
	for (const { start, end } of wanted) {
		signal.throwIfAborted();
		const timeout = new AbortController();
		let timer;
		const reset = () => {
			clearTimeout(timer);
			timer = setTimeout(() => timeout.abort(), 60000);
		};
		reset();
		try {
			const response = await request(url, {
				headers: { Range: "bytes=" + start + "-" + (end - 1) },
				credentials: "omit", cache: "no-store", signal: AbortSignal.any([signal, timeout.signal]),
			});
			if (response.status !== 206 && response.status !== 200) {
				throw Object.assign(new Error("Lightweight update request failed"), { statusCode: response.status });
			}
			const whole = response.status === 200;
			if (whole) total = transferred + descriptor.size;
			else check(response.headers.get("content-range") === "bytes " + start + "-" + (end - 1) + "/" + descriptor.size);
			const size = whole ? descriptor.size : end - start;
			const length = response.headers.get("content-length");
			check(length === null || Number(length) === size);
			const bytes = Buffer.alloc(size);
			let count = 0;
			for await (const chunk of response.body) {
				signal.throwIfAborted();
				reset();
				check(count + chunk.length <= size);
				bytes.set(chunk, count);
				count += chunk.length;
				transferred += chunk.length;
				progress({ transferred, total, bytesPerSecond: Math.round(1000 * transferred / Math.max(1, Date.now() - started)) });
			}
			check(count === size);
			let offset = 0;
			for (const [i, item] of descriptor.parts.entries()) {
				if (whole || (offset >= start && offset < end)) {
					const at = whole ? offset : offset - start;
					const data = bytes.subarray(at, at + item.size);
					check(hash(data) === item.hash);
					if (!whole || offset >= start) await fs.promises.writeFile(member(stage, i + ".br"), data, { flag: "wx" });
				}
				offset += item.size;
			}
			if (whole) break;
		} catch (error) {
			if (timeout.signal.aborted) throw Object.assign(new Error("Request timed out"), { code: "ETIMEDOUT" });
			timeout.abort();
			throw error;
		} finally { clearTimeout(timer); }
	}
}

async function startWorker(stage, root, local, info, signal) {
	const node = member(root, SERVER + "dsh/node.exe");
	const digest = createHash("sha256");
	for await (const chunk of fs.createReadStream(node)) digest.update(chunk);
	check(digest.digest("hex") === local.node, "DSH_QUICK_LOCAL");
	// Bootstrap only from this version's own asar and bundled runtime, never
	// from the incoming package. Keep paths and Node options out of IPC.
	const script = "dsh-quick-worker.cjs";
	for (const name of [script, "dsh-quick-files.cjs"]) {
		await fs.promises.writeFile(member(stage, name), fs.readFileSync(path.join(__dirname, name)), { flag: "wx" });
	}
	signal.throwIfAborted();
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/^(NODE_|ELECTRON_RUN_AS_NODE|LH_DSH_QUICK_START|LH_DSH_ROLLED_BACK)/i.test(key)) delete env[key];
	const child = spawn(node, ["--no-addons", "--no-global-search-paths", member(stage, script)], {
		detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env, cwd: root,
	});
	const dispose = () => { if (child.connected) child.disconnect(); };
	const command = (op, extra) => new Promise((resolve, reject) => {
		const fail = code => done(Object.assign(new Error("Update helper unavailable"), { code }));
		const exit = () => fail("DSH_QUICK_LOCAL");
		const result = reply => reply.ok === op ? done() : fail(reply.error);
		const abort = () => fail("ABORT_ERR");
		const done = error => {
			child.off("error", exit);
			child.off("exit", exit);
			child.off("message", result);
			signal.removeEventListener("abort", abort);
			if (error) reject(error);
			else resolve();
		};
		if (signal.aborted || !child.connected) return exit();
		signal.addEventListener("abort", abort, { once: true });
		child.once("error", exit);
		child.once("exit", exit);
		child.once("message", result);
		child.send({ op, ...extra }, error => { if (error) exit(); });
	});
	try {
		await command("prepare", { local, version: info.version, descriptor: info.dshQuick });
		return {
			verify: () => command("verify"),
			arm: async () => { await command("arm"); child.unref(); child.channel?.unref(); },
			dispose,
		};
	} catch (error) { dispose(); throw error; }
}

function createQuickUpdater({ local, exe, request, idle, quit, rolledBack }) {
	return {
		// A fresh check after rollback must not repeat the same failed swap.
		offer: info => rolledBack && info.version === rolledBack
			? { fallback: "DSH_QUICK_ROLLBACK", failed: "install" } : offer(local, info.dshQuick),
		async prepare(info, signal, progress, preparing) {
			check(offer(local, info.dshQuick).quick && path.basename(exe) === EXE);
			const root = directory(path.dirname(exe));
			const resources = directory(path.join(root, "resources"));
			const stage = await fs.promises.mkdtemp(path.join(resources, ".dsh-quick-"));
			try {
				await downloadParts(stage, local, info, request, signal, progress);
				signal.throwIfAborted();
				preparing();
				return await startWorker(stage, root, local, info, signal);
			} catch (error) {
				await cleanup(stage).catch(() => {});
				throw error;
			}
		},
		idle, quit,
	};
}

module.exports = { createQuickUpdater, downloadParts, offer, ranges };
