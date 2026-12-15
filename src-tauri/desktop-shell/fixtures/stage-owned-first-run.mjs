// Isolated test input builder, never installed or exposed as a product command.
// It runs the actual packaging stager, not a test worker or alternate launcher.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DSH_RUNTIME_FILES } from "../../../scripts/dsh-runtime-files.mjs";
import { FIRST_RUN_SOURCE_PATHS } from "../../../scripts/tauri-first-run-resources.mjs";

const source = fileURLToPath(new URL("../../../", import.meta.url));
const work = process.cwd();
const input = path.join(work, "synthetic-repo");
const nextServer = `
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const profile = path.dirname(process.env.LH_DATA_DIR ?? "");
if (process.env.HOSTNAME !== "127.0.0.1" ||
    process.env.LH_TAURI_SERVICE_BRIDGE !== "1" ||
    !path.isAbsolute(profile) || !process.send ||
    fs.readFileSync(path.join(profile, "legacy-archive"), "utf8") !== '{"kind":"skipped","version":1}\\n') {
    process.exit(9);
}
const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/synthetic-first-run") {
        response.writeHead(200, { Connection: "close" }).end("synthetic staged runtime");
    } else {
        response.writeHead(404, { Connection: "close" }).end();
    }
});
let stopping = false;
function stop() {
    if (stopping) return;
    stopping = true;
    fs.writeFileSync(path.join(profile, "synthetic-stop-started"), "");
    const until = Date.now() + 4000;
    const timer = setInterval(() => {
        if (fs.existsSync(path.join(profile, "synthetic-allow-stop"))) {
            clearInterval(timer);
            server.close(() => {
                fs.writeFileSync(path.join(profile, "synthetic-stop-finished"), "");
                process.exit(0);
            });
        } else if (Date.now() >= until) {
            clearInterval(timer);
            server.close(() => process.exit(2));
        }
    }, 8);
}
process.on("disconnect", stop);
process.on("SIGTERM", stop);
server.listen(Number(process.env.PORT), "127.0.0.1", () => {
    process.send({
        channel: "lh:tauri-service", version: 1, op: "ready",
        host: "127.0.0.1", port: Number(process.env.PORT),
    });
});
`;

function fail(stage) {
	throw new Error(stage);
}

function requirePrivateEmptyFixture() {
	const state = fs.lstatSync(work);
	if (process.argv.length !== 2 || fs.realpathSync(work) !== work ||
		!path.basename(work).startsWith("lh-owned-first-run-stage-") || !state.isDirectory() ||
		typeof process.getuid !== "function" || state.uid !== process.getuid() || (state.mode & 0o077) !== 0 ||
		fs.readdirSync(work).length !== 0) fail("not-a-new-private-stage-fixture");
}

function destination(relative) {
	const target = path.join(input, relative);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	return target;
}

function write(relative, content) {
	fs.writeFileSync(destination(relative), content, { flag: "wx" });
}

function copySource(relative) {
	fs.copyFileSync(path.join(source, relative), destination(relative), fs.constants.COPYFILE_EXCL);
}

try {
	requirePrivateEmptyFixture();
	fs.mkdirSync(input);
	for (const name of [
		"scripts/stage-tauri-resources.mjs", "scripts/dsh-runtime-files.mjs",
		"scripts/tauri-first-run-resources.mjs", "scripts/tauri-service-bridge.cjs",
		...FIRST_RUN_SOURCE_PATHS,
	]) copySource(name);
	const standalone = ".next/standalone/";
	write(standalone + "server.js", nextServer);
	write(standalone + "package.json", '{"name":"synthetic-first-run","type":"commonjs"}');
	for (const role of [".next/server", ".next/static", "node_modules", "public", "core-plugins"]) {
		fs.mkdirSync(path.join(input, standalone, role), { recursive: true });
	}
	write(standalone + "scripts/plugin-loader.cjs", "// Test placeholder; never loaded.\n");
	for (const role of DSH_RUNTIME_FILES) {
		const content = "Synthetic unused DSH input: " + role;
		write("runtime/dsh/" + role, content);
		write(".next/dsh/" + role, content);
	}
	fs.mkdirSync(path.join(input, ".next/dsh/node_modules"), { recursive: true });
	const host = fs.realpathSync(process.execPath);
	const bundled = destination(".next/dsh/node");
	fs.copyFileSync(host, bundled, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
	fs.chmodSync(bundled, 0o700);
	// This fixture is NOT a Node redistribution/installer license check.
	write(".next/dsh/LICENSE-node", "Synthetic test fixture only; not an installer notice.\nCopyright Node.js contributors\n");

	const result = spawnSync(host, [path.join(input, "scripts/stage-tauri-resources.mjs")], {
		cwd: work, env: {}, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, maxBuffer: 16_384,
	});
	if (result.error || result.status !== 0) fail("actual-stager-did-not-succeed");
	if (!fs.lstatSync(path.join(input, ".next/tauri-resources/server/first-run/owned-worker.mjs")).isFile()) {
		fail("actual-stager-missing-fixed-worker");
	}
	process.stdout.write("LH_OWNED_FIRST_RUN_STAGE_CREATED\n");
} catch (error) {
	const stage = error instanceof Error ? error.message : "";
	const known = ["not-a-new-private-stage-fixture", "actual-stager-did-not-succeed",
		"actual-stager-missing-fixed-worker"];
	process.stderr.write(known.includes(stage) ? stage + "\n" : "synthetic-staging-input-unavailable\n");
	process.exitCode = 1;
}
