const betaServiceChannel = "lh:windows-private-beta-service";
const betaServiceHost = "127.0.0.1";
const betaHex = /^[0-9a-f]{64}$/u;
const betaServiceRefused = () => new Error("The private Windows DSH beta server has not been admitted.");

/** Private parent-pipe rendezvous, not request authentication. The locked
 * standalone server sets __NEXT_PRIVATE_ORIGIN from its actual listener
 * before running this hook; the parent never supplies that variable.
 */
export async function registerOwnedPrivateBeta() {
	const port = Number(process.env.PORT);
	const origin = `http://${betaServiceHost}:${port}`;
	const node = process.env.LH_DSH_NODE;
	const dsh = process.env.LH_DSH_RUNTIME_DIR;
	const auth = process.env.LH_AUTH_FILE;
	const live = () => process.connected === true && typeof process.send === "function" &&
		process.env.LH_WINDOWS_PRIVATE_DSH_BETA === "1" && process.env.LH_TAURI_SERVICE_BRIDGE === undefined &&
		process.env.NODE_ENV === "production" && process.env.LH_DESKTOP_SERVER === "1" &&
		process.env.HOSTNAME === betaServiceHost && Number.isInteger(port) && port >= 1024 && port <= 65_535 &&
		process.env.PORT === String(port) && process.env.__NEXT_PRIVATE_ORIGIN === origin &&
		betaHex.test(process.env.LH_DESKTOP_API_SECRET ?? "");
	if (!live() || !node || !dsh || !auth || (process.platform === "win32" && process.version !== "v26.15.0")) {
		throw betaServiceRefused();
	}
	const { lstatSync, realpathSync } = await import("node:fs");
	const path = await import("node:path");
	const resource = (file: string, directory: boolean) => {
		const metadata = lstatSync(/* turbopackIgnore: true */ file, { throwIfNoEntry: false });
		return metadata && (directory ? metadata.isDirectory() : metadata.isFile() && metadata.nlink === 1) &&
			!path.relative(file, realpathSync.native(/* turbopackIgnore: true */ file));
	};
	try {
		const server = path.dirname(dsh);
		const standalone = path.join(/* turbopackIgnore: true */ server, "standalone");
		const entry = path.join(/* turbopackIgnore: true */ standalone, "server.js");
		const binary = process.platform === "win32" ? "node.exe" : "node";
		if (!path.isAbsolute(dsh) || path.basename(dsh) !== "dsh" || path.basename(server) !== "server" ||
			path.join(/* turbopackIgnore: true */ dsh, binary) !== node || path.relative(process.execPath, node) ||
			path.relative(process.cwd(), standalone) || !process.argv[1] || path.relative(process.argv[1], entry) ||
			!resource(server, true) || !resource(standalone, true) || !resource(dsh, true) ||
			!resource(node, false) || !resource(entry, false)) throw betaServiceRefused();
		const { privateDshBetaRuntimePresent } = await import("./private-dsh-beta.ts");
		const safeProfile = () => privateDshBetaRuntimePresent() &&
			(!lstatSync(/* turbopackIgnore: true */ auth, { throwIfNoEntry: false }) || resource(auth, false));
		if (!live() || !safeProfile()) throw betaServiceRefused();

		await new Promise<void>((resolve, reject) => {
			const prefix = { channel: betaServiceChannel, version: 1 };
			let phase = "waiting";
			let nativeEntry: { accept: (packet: unknown) => void; dispose: () => void } | undefined;
			let shutdown: (() => Promise<void>) | undefined;
			// The Node-only inert bootstrap route can observe this listener,
			// not the desktop capability, nonce, profile or any data grant.
			// `fail` revokes it synchronously by setting phase to closed.
			Object.defineProperty(globalThis, Symbol.for("learnharness.private-beta-owned-listener.v1"), {
				value: () => phase === "ready" && live() ? port : undefined,
			});
			const timeout = setTimeout(fail, 8_000);
			function fail() {
				if (phase === "closed") return;
				const answered = phase === "ready";
				phase = "closed";
				clearTimeout(timeout);
				process.off("message", onMessage);
				process.off("disconnect", fail);
				nativeEntry?.dispose();
				if (!answered) reject(betaServiceRefused());
				else {
					// Do not leave a serving child after the owner is gone. An
					// existing DSH worker gets a bounded best-effort shutdown.
					setTimeout(() => process.exit(2), 800).unref();
					void Promise.resolve().then(() => shutdown?.()).then(() => process.exit(2), () => process.exit(2));
				}
			}
			function onMessage(packet: unknown) {
				if (phase === "ready" && packet && typeof packet === "object" && "channel" in packet && packet.channel === "lh:dsh") {
					nativeEntry?.accept(packet);
					return;
				}
				if (!live() || phase !== "waiting" || !packet || typeof packet !== "object" || Array.isArray(packet) ||
					Object.keys(packet).length !== 6 || !["channel", "version", "op", "nonce", "host", "port"].every(key => Object.hasOwn(packet, key)) ||
					!("channel" in packet && packet.channel === betaServiceChannel && "version" in packet && packet.version === 1 &&
					"op" in packet && packet.op === "start" && "nonce" in packet && typeof packet.nonce === "string" && betaHex.test(packet.nonce) &&
					"host" in packet && packet.host === betaServiceHost && "port" in packet && packet.port === port)) return fail();
				const nonce = packet.nonce;
				phase = "attaching";
				void (async () => {
					try {
						const [runtime, { createPrivateBetaNativeEntryIpc }] = await Promise.all([
							import("./dsh-runtime.ts"), import("./private-beta-native-entry-ipc.ts"),
						]);
						if (phase !== "attaching" || !live() || !safeProfile() ||
							typeof runtime.readOwnedPrivateBetaDshDesktopEntryLease !== "function" ||
							typeof runtime.shutdownDshRuntime !== "function") return fail();
						shutdown = runtime.shutdownDshRuntime;
						nativeEntry = createPrivateBetaNativeEntryIpc({
							nonce, read: runtime.readOwnedPrivateBetaDshDesktopEntryLease,
							live: () => phase === "ready" && live() && process.env.LH_DSH_RUNTIME_DIR === dsh &&
								process.env.LH_DSH_NODE === node && process.env.LH_AUTH_FILE === auth && !!safeProfile(),
							send: response => {
								if (!process.connected || !process.send) return fail();
								try { process.send(response, error => { if (error) fail(); }); }
								catch { fail(); }
							},
						});
						process.send?.({ ...prefix, op: "owned-ready", nonce, host: betaServiceHost, port }, error => {
							if (error || phase !== "attaching" || !live()) return fail();
							phase = "ready";
							clearTimeout(timeout);
							resolve();
						});
					} catch { fail(); }
				})();
			}
			process.on("message", onMessage);
			process.once("disconnect", fail);
			try {
				if (!live()) return fail();
				process.send?.({ ...prefix, op: "hello" }, error => { if (error) fail(); });
			} catch { fail(); }
		});
	} catch { throw betaServiceRefused(); }
}
