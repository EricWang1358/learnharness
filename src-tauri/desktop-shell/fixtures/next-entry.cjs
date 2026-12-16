// Synthetic Next-formatted standalone entry for the real installed Node bridge.
// This file is never embedded in the native application.
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { HOSTNAME, PORT, LH_DATA_DIR, LH_AUTH_FILE, LH_DESKTOP_API_SECRET, LH_TAURI_SERVICE_BRIDGE } = process.env;
const profile = path.dirname(LH_DATA_DIR ?? "");
if (HOSTNAME !== "127.0.0.1" || LH_TAURI_SERVICE_BRIDGE !== "1" ||
    !/^[a-f0-9]{64}$/.test(LH_DESKTOP_API_SECRET) || !process.send ||
    !path.isAbsolute(profile) || LH_AUTH_FILE !== path.join(profile, "auth.json") ||
    fs.readdirSync(profile).length !== 0) {
    process.exit(9);
}

const server = http.createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/shell-fixture") {
        response.writeHead(404).end();
    } else {
        const body = "synthetic-shell-ready";
        response.writeHead(200, { Connection: "close", "Content-Length": Buffer.byteLength(body) });
        response.end(body, () => {
            if (fixtureMode === "service-lost") server.close(() => process.exit(23));
        });
    }
});

const close = () => {
    fs.writeFileSync(path.join(profile, "stop-witness"), "cooperative");
    server.close(() => process.exit(0));
};
process.on("SIGTERM", close);
process.on("disconnect", close);
server.listen(Number(PORT), HOSTNAME, () => {
    fs.writeFileSync(path.join(profile, "ready-port"), PORT);
    process.send({
        channel: "lh:tauri-service",
        version: 1,
        op: "ready",
        host: fixtureMode === "mismatched-ready" ? "127.0.0.2" : HOSTNAME,
        port: Number(PORT),
    });
});
