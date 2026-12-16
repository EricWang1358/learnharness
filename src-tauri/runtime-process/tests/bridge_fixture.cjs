// Exercise the real Node child and loopback socket, not the production bridge.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const readline = require("node:readline");

const forbidden = /^(NODE_|LD_|DYLD_|ELECTRON_|__NEXT_PRIVATE_|LH_)/i;
if (process.argv.length !== 2 || Object.keys(process.env).some(key => forbidden.test(key))) {
    process.exit(2);
}
if (scenario === "environment" && (process.env.LANG !== "C.UTF-8" ||
    ["SYNTHETIC_UNRELATED_CREDENTIAL", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "HTTPS_PROXY", "DSH_AGENTS_HOME"]
        .some(key => process.env[key] !== undefined))) {
    process.exit(5);
}
const control = readline.createInterface({ input: process.stdin });
const send = (...frames) => process.stdout.write(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
let config;
let socket;
let exiting = false;
let dshOpens = 0;
// The mismatched receipt cases bypass the real Node validator on purpose
// so the Rust receiver has to reject every bad private frame independently.
function dshFixture(input) {
    const token = Buffer.alloc(32, 0xbd).toString("base64url");
    const otherId = "f".repeat(32);
    const entry = { version: 1, op: "dsh-entry", id: input.id, port: config.port === 65535 ? 65534 : config.port + 1, launchToken: token };
    ++dshOpens;
    switch (scenario) {
        case "dsh-wrong-id": return send({ ...entry, id: otherId });
        case "dsh-wrong-version": return send({ ...entry, version: 2 });
        case "dsh-classroom-port": return send({ ...entry, port: config.port });
        case "dsh-zero-port": return send({ ...entry, port: 0 });
        case "dsh-default-http-port": return send({ ...entry, port: 80 });
        case "dsh-noncanonical-token": return send({ ...entry, launchToken: token.slice(0, -1) + "B" });
        case "dsh-extra-field": return send({ ...entry, host: "127.0.0.1" });
        case "dsh-duplicate-port":
            return process.stdout.write(JSON.stringify(entry).slice(0, -1) + ',"port":' + entry.port + "}\n");
        case "dsh-foreign-closed":
            if (dshOpens === 1) return send(entry, { version: 1, op: "dsh-closed", id: otherId });
            return send({ version: 1, op: "dsh-error", id: input.id, code: "busy" });
        default: return process.exit(7);
    }
}
function exitAfter(...frames) {
    exiting = true;
    control.close();
    process.stdin.pause();
    process.stdout.write(frames.map(frame => JSON.stringify(frame) + "\n").join(""), () => process.exit(0));
}
control.on("close", () => {
    // Most protocol fixtures cooperate on EOF. The STOP-timeout scenario
    // deliberately keeps listening so Rust must use bounded force cleanup.
    if (exiting || scenario === "stop-timeout" || scenario === "stubborn-with-leaf") return;
    if (socket) socket.close(() => process.exit(0));
    else process.exit(0);
});
control.on("line", line => {
    const input = JSON.parse(line);
    if (!config) {
        if (input.version !== 1 || input.op !== "start" || !Number.isInteger(input.port)
            || !path.isAbsolute(input.profileDir) || !/^[a-f0-9]{64}$/.test(input.desktopApiSecret)
            || Object.keys(input).sort().join(",") !== "desktopApiSecret,op,port,profileDir,version") {
            process.exit(3);
        }
        config = input;
        socket = net.createServer(client => client.end());
        socket.listen(input.port, "127.0.0.1", () => {
            fs.writeFileSync(path.join(config.profileDir, "start-witness"), "start");
            const ready = { version: 1, op: "ready", host: "127.0.0.1", port: input.port };
            switch (scenario) {
                case "startup-timeout": return;
                case "pipe-closed": return fs.closeSync(1);
                case "exit-with-leaf":
                case "stubborn-with-leaf": {
                    const { spawn } = require("node:child_process");
                    const port = fs.readFileSync(path.join(config.profileDir, "leaf-port"), "utf8");
                    const witness = path.join(config.profileDir, "leaf-witness");
                    spawn(process.execPath, [path.join(__dirname, "standalone", "tree-leaf.cjs"), port, witness],
                        { stdio: "ignore", windowsHide: true }).unref();
                    const timer = setInterval(() => {
                        if (!fs.existsSync(witness)) return;
                        clearInterval(timer);
                        // This is either a leader gone before any ready/status
                        // frame, or a live leader that ignores STOP and EOF.
                        if (scenario === "exit-with-leaf") process.exit(12);
                        else send(ready);
                    }, 10);
                    return;
                }
                case "oversize": return process.stdout.write("x".repeat(8194));
                case "wrong-host": return send({ ...ready, host: "192.0.2.1" });
                case "wrong-port": return send({ ...ready, port: input.port === 1 ? 2 : 1 });
                case "extra-field": return send({ ...ready, desktopApiSecret: input.desktopApiSecret });
                case "duplicate-property":
                    return process.stdout.write(JSON.stringify(ready).slice(0, -1) + ',"port":' + input.port + "}\n");
                case "duplicate-ready": return send(ready, ready);
                case "known-error":
                    return send({ version: 1, op: "error", code: "startup_failed" });
                default: return send(ready);
            }
        });
        return;
    }
    if (input.op === "dsh-open" && scenario.startsWith("dsh-")) {
        if (input.version !== 1 || !/^[a-f0-9]{32}$/.test(input.id)
            || Object.keys(input).sort().join(",") !== "id,op,version") process.exit(6);
        return dshFixture(input);
    }
    if (input.version !== 1 || input.op !== "stop" || Object.keys(input).sort().join(",") !== "op,version") {
        process.exit(4);
    }
    fs.writeFileSync(path.join(config.profileDir, "stop-witness"), "stop");
    if (scenario === "stop-timeout" || scenario === "stubborn-with-leaf") return;
    const stopped = { version: 1, op: "stopped" };
    socket.close(() => {
        if (scenario === "duplicate-stopped") exitAfter(stopped, stopped);
        else exitAfter(stopped);
    });
});
