// A synthetic Next entry for ABI testing the pinned, real Node bridge.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { HOSTNAME, PORT, LH_DATA_DIR, LH_AUTH_FILE, LH_DESKTOP_API_SECRET, LH_TAURI_SERVICE_BRIDGE } = process.env;
if (HOSTNAME !== "127.0.0.1" || LH_TAURI_SERVICE_BRIDGE !== "1" || !/^[a-f0-9]{64}$/.test(LH_DESKTOP_API_SECRET)
    || !path.isAbsolute(LH_DATA_DIR) || LH_AUTH_FILE !== path.join(path.dirname(LH_DATA_DIR), "auth.json")
    || process.env.NODE_OPTIONS !== undefined || process.send === undefined) {
    process.exit(8);
}

if (termBehavior === "environment" && (process.env.LANG !== "C.UTF-8" ||
    LH_DESKTOP_API_SECRET !== "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" ||
    ["SYNTHETIC_UNRELATED_CREDENTIAL", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "HTTPS_PROXY", "DSH_AGENTS_HOME"]
        .some(key => process.env[key] !== undefined))) {
    process.exit(9);
}

const profile = path.dirname(LH_DATA_DIR);
const ready = () => {
    fs.writeFileSync(path.join(profile, "start-witness"), "start");
    process.send({ channel: "lh:tauri-service", version: 1, op: "ready", host: HOSTNAME, port: Number(PORT) });
};
const server = http.createServer((_request, response) => response.end("fixture"));
server.listen(Number(PORT), HOSTNAME, () => {
    if (termBehavior !== "leave-leaf") return ready();
    const { spawn } = require("node:child_process");
    const witness = path.join(profile, "leaf-witness");
    const port = fs.readFileSync(path.join(profile, "leaf-port"), "utf8");
    // Remains in the inherited OS scope, but deliberately outlives Next.
    spawn(process.execPath, [path.join(__dirname, "tree-leaf.cjs"), port, witness],
        { stdio: "ignore", windowsHide: true }).unref();
    const timer = setInterval(() => {
        if (!fs.existsSync(witness)) return;
        clearInterval(timer);
        ready();
    }, 10);
});
if (termBehavior.startsWith("dsh-")) {
    const token = Buffer.alloc(32, 0xbd).toString("base64url");
    const dshPort = Number(PORT) === 65535 ? 65534 : Number(PORT) + 1;
    const url = "http://127.0.0.1:" + dshPort + "/?token=" + token;
    let opens = 0;
    const onceFlag = (flag, action) => {
        const signal = path.join(profile, flag);
        const timer = setInterval(() => {
            if (!fs.existsSync(signal)) return;
            clearInterval(timer);
            fs.unlinkSync(signal);
            action();
        }, 10);
        timer.unref();
    };
    process.on("message", packet => {
        if (packet?.channel !== "lh:dsh" || packet.op !== "open" || !/^[a-f0-9]{32}$/.test(packet.id)) return;
        const reply = () => process.send({ channel: "lh:dsh", op: "entry", id: packet.id, url });
        if (++opens === 1 && termBehavior === "dsh-timeout") onceFlag("dsh-release", reply);
        else reply();
    });
    onceFlag("dsh-close", () => process.send({ channel: "lh:dsh", op: "closed" }));
    if (termBehavior === "dsh-exit") onceFlag("dsh-exit", () => process.exit(7));
}
const close = () => server.close(() => process.exit(0));
process.on("SIGTERM", () => {
    if (termBehavior === "delayed") {
        setTimeout(() => {
            fs.writeFileSync(path.join(path.dirname(LH_DATA_DIR), "stop-witness"), "cooperative");
            close();
        }, 1000);
    } else if (termBehavior === "ignore") {
        fs.writeFileSync(path.join(path.dirname(LH_DATA_DIR), "term-witness"), "waiting for escalation");
    } else close();
});
process.on("disconnect", close);
