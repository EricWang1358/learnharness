"use strict";
// One internal, authenticated CUDA server per active Qwen worker. No model
// downloads, API keys from the parent, transcript files or cloud fallback.
const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const manifest = require("./qwen-manifest.cjs");
// Accept only a known tier from the supervisor, never a caller-supplied path.
const tier = process.argv[2] ?? manifest.id;
const spec = tier === manifest.q4.id ? manifest.q4 : tier === manifest.id ? manifest : null;
if (!spec) throw Error("Unknown Qwen3-ASR model");
const { splitAtQuietPoints, pcm16ToFloat32 } = require("./split.cjs");

const host = "127.0.0.1";
let child = null;
let loading = null;
let closing = false;
let busy = false;

function shutdown() {
	if (closing) return;
	closing = true;
	if (!child) process.exit(0);
	child.once("close", () => process.exit(0));
	child.kill();
	setTimeout(() => process.exit(1), 5000).unref();
}
process.once("disconnect", shutdown);
process.once("exit", () => child?.kill());

function send(message) {
	if (process.connected && !closing) process.send(message, error => { if (error) shutdown(); });
}

async function start(dir) {
	const bin = path.join(dir, spec.runtime.folder);
	// The installation lives in user data. Recheck the executable and all
	// DLLs immediately before launching, including after an idle restart.
	if (process.platform !== "win32" || process.arch !== "x64" ||
		!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(bin).isDirectory() ||
		fs.readdirSync(bin).length !== spec.runtime.files.length) throw Error();
	for (const file of spec.runtime.files) {
		const name = path.join(bin, file.name);
		const stat = fs.lstatSync(name);
		if (!stat.isFile() || stat.size !== file.size) throw Error();
		const hash = createHash("sha256");
		for await (const chunk of fs.createReadStream(name)) hash.update(chunk);
		if (hash.digest("hex") !== file.sha256) throw Error();
	}
	const weights = spec.files[0];
	const model = fs.lstatSync(path.join(dir, weights.name));
	if (!model.isFile() || model.size !== weights.size) throw Error();

	const socket = net.createServer().listen(0, host);
	await once(socket, "listening");
	const port = socket.address().port;
	await new Promise(resolve => socket.close(resolve));
	const key = randomBytes(32).toString("hex");
	const base = "http://" + host + ":" + port;
	const headers = { Authorization: "Bearer " + key };
	const env = {
		CRISPASR_API_KEYS: key, HF_HUB_OFFLINE: "1",
		PATH: bin + ";" + path.join(process.env.SystemRoot, "System32"),
	};
	for (const name of ["SystemRoot", "TEMP", "TMP", "USERPROFILE"]) if (process.env[name]) env[name] = process.env[name];
	const proc = spawn(path.join(bin, "crispasr.exe"), [
		"--server", "--host", host, "--port", String(port), "--backend", "qwen3-1.7b",
		"--language", "auto", "--gpu-backend", "cuda", "--model", path.join("..", weights.name),
	], { cwd: bin, env, windowsHide: true, stdio: "ignore" });
	child = proc;
	const stopped = () => {
		if (child !== proc) return;
		child = null;
		loading = null;
		send({ state: "failed" });
	};
	proc.once("error", stopped);
	proc.once("exit", stopped);
	const deadline = Date.now() + 65_000;
	while (child === proc && !closing && Date.now() < deadline) {
		try {
			const reply = await fetch(base + "/health", { headers, signal: AbortSignal.timeout(1500), redirect: "error" });
			const info = await reply.json();
			if (reply.ok && info.status === "ok" && info.backend === "qwen3-1.7b" && child === proc) {
				send({ state: "ready" });
				return { base, headers, proc };
			}
		} catch { /* The socket opens after loading the model. */ }
		await wait(80);
	}
	throw Error();
}

function ensureReady(dir) {
	if (!loading) {
		send({ state: "loading" });
		const pending = start(dir).catch(() => {
			if (loading === pending) {
				child?.kill();
				loading = null;
				send({ state: "failed" });
			}
			throw Error("Qwen3-ASR could not start");
		});
		loading = pending;
	}
	return loading;
}

function wave(pcm) {
	const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	const h = Buffer.alloc(44);
	h.write("RIFF"); h.writeUInt32LE(data.length + 36, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
	h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
	return new Blob([h, data], { type: "audio/wav" });
}

async function transcribePart(dir, pcm) {
	const { base, headers, proc } = await ensureReady(dir);
	if (proc !== child || closing) throw Error();
	const body = new FormData();
	body.append("file", wave(pcm), "speech.wav");
	body.append("response_format", "json");
	const response = await fetch(base + "/v1/audio/transcriptions", {
		method: "POST", headers, body, signal: AbortSignal.timeout(210_000), redirect: "error",
	});
	if (!response.ok) { await response.body?.cancel(); throw Error(); }
	const result = await response.json();
	if (typeof result.text !== "string") throw Error();
	return result.text.trim();
}

async function transcribe(dir, pcm) {
	if (!(pcm instanceof Uint8Array) || pcm.byteLength % 2 || pcm.byteLength > 90 * 32000) throw Error();
	// The Qwen endpoint can silently drop the beginning of a 90-second clip.
	// Use the same bounded, contiguous windows as the other local engines.
	const samples = pcm16ToFloat32(pcm);
	const parts = [];
	for (const [start, end] of splitAtQuietPoints(samples, 16000)) {
		if (end - start < 4800 || !samples.subarray(start, end).some(n => Math.abs(n) >= 0.01)) continue;
		const text = await transcribePart(dir, pcm.subarray(start * 2, end * 2));
		if (text) parts.push(text);
	}
	return parts.join(" ").replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, "$1");
}

process.on("message", async message => {
	if (!message || closing) return;
	const { id, type, dir, pcm } = message;
	if (type === "stop") return shutdown();
	if (type === "warmup") {
		void ensureReady(dir).catch(() => {});
		return;
	}
	if (type !== "transcribe") return;
	if (busy) return send({ id, error: "Qwen3-ASR is busy" });
	busy = true;
	try {
		send({ id, text: await transcribe(dir, pcm) });
	} catch {
		send({ id, error: "Qwen3-ASR transcription failed" });
	} finally {
		busy = false;
	}
});
