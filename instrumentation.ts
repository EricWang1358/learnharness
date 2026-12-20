/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		// Intent only selects the fail-closed private startup. Never enter
		// the ordinary catalog/plugins or announce Tauri READY from here.
		if (process.env.LH_WINDOWS_PRIVATE_DSH_BETA !== undefined) {
			const { registerOwnedPrivateBeta } = await import("./src/server/private-dsh-beta-instrumentation.ts");
			await registerOwnedPrivateBeta();
			return;
		}
		// Node's 250 ms per-address default abandons slow IPv4 connects on DNS64 networks with no IPv6 route.
		(await import("node:net")).setDefaultAutoSelectFamilyAttemptTimeout(2000);
		if (process.env.LH_DESKTOP_SERVER === "1" && process.env.LH_DSH_RUNTIME_DIR) {
			const { attachDshDesktop } = await import("./src/server/dsh-runtime.ts");
			attachDshDesktop();
			// Loading the optional GPU model must not delay opening the classroom.
			void import("./src/server/local-stt/http.ts").then(m => m.preloadSelectedVoice()).catch(() => {});
		}
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		const { initializePlugins } = await import("./src/server/plugins.ts");
		try { await initializePlugins(); }
		catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }

		// The locked standalone server starts listening before it initializes
		// request handlers. Announce app initialization over inherited IPC, not
		// Next's early stdout banner. With no opt-in, existing shells are unchanged.
		const host = "127.0.0.1";
		const port = Number(process.env.PORT);
		if (process.env.LH_TAURI_SERVICE_BRIDGE === "1" && process.env.LH_DESKTOP_SERVER === "1" &&
			process.env.HOSTNAME === host && Number.isInteger(port) && port >= 1 && port <= 65_535 &&
			process.env.__NEXT_PRIVATE_ORIGIN === "http://" + host + ":" + port &&
			/^[a-f0-9]{64}$/.test(process.env.LH_DESKTOP_API_SECRET ?? "") && process.connected && process.send) {
			process.send({ channel: "lh:tauri-service", version: 1, op: "ready", host, port }, () => {});
		}
	}
}
