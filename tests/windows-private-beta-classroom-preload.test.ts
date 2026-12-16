import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { MessageChannel, type MessagePort } from "node:worker_threads";

const source = readFileSync(new URL("../electron/windows-private-beta-classroom-preload.cjs", import.meta.url), "utf8");
const origin = "http://127.0.0.1:45678";
const nonce = "ab".repeat(32);
const boot = "/__lh_beta_bootstrap";
const lesson = "/chat/new";

function isolatedPreloadFixture(t: TestContext, pathname: string, contextId: string | undefined, mainFrame = true, initiallyLoading = false, isolated = true, sandboxed = true) {
	const navigation: string[] = [];
	const sent: { channel: string; witness: object; port?: MessagePort }[] = [];
	let imports = 0;
	const location = { href: origin + pathname, replace: (target: string) => { navigation.push(target); } };
	const surface = new EventTarget();
	const context = {
		document: { readyState: initiallyLoading ? "loading" : "complete" }, window: Object.assign(surface, { location }), URL, MessageChannel,
		process: { isMainFrame: mainFrame, contextId, contextIsolated: isolated, sandboxed }, setTimeout, clearTimeout,
		require(module: string) {
			assert.equal(module, "electron");
			imports++;
			return { ipcRenderer: { postMessage(channel: string, witness: object, ports: MessagePort[]) {
				assert.equal(ports.length, 1);
				sent.push({ channel, witness: JSON.parse(JSON.stringify(witness)), port: ports[0] });
			} } };
		},
	};
	runInNewContext(source, context);
	t.after(() => {
		surface.dispatchEvent(new Event("pagehide"));
		for (const { port } of sent) port?.close();
	});
	if (initiallyLoading) {
		assert.deepEqual(sent, [], "registration must wait for its browser document");
		context.document.readyState = "complete";
		surface.dispatchEvent(new Event("DOMContentLoaded"));
		assert.deepEqual(sent, [], "a synthetic page event must not arm the preload");
	}
	return { sent, get imports() { return imports; }, location, navigation, surface };
}

async function respond(port: MessagePort, challenge: string) {
	const ack = once(port, "message", { signal: AbortSignal.timeout(1_000) });
	port.postMessage({ version: 1, op: "challenge", nonce: challenge });
	return (await ack)[0];
}

test("one private isolated context answers a native challenge and accepts only the fixed owner entry", async t => {
	const f = isolatedPreloadFixture(t, boot, "renderer-context-41");
	assert.equal(f.imports, 1);
	const record = f.sent[0];
	assert.ok(record?.port);
	assert.equal(record.channel, "lh:private-beta:classroom-context");
	assert.deepEqual(record.witness, { version: 1, contextId: "renderer-context-41", page: "bootstrap" });
	assert.deepEqual(await respond(record.port, nonce), { version: 1, op: "context", nonce, contextId: "renderer-context-41" });
	const closed = once(record.port, "close", { signal: AbortSignal.timeout(1_000) });
	record.port.postMessage({ version: 1, op: "enter", nonce });
	await closed;
	assert.deepEqual(f.navigation, [origin + lesson]);
});

test("the classroom acknowledges its own realm but never grants a second navigation", async t => {
	const f = isolatedPreloadFixture(t, lesson, "renderer-context-42");
	const record = f.sent[0];
	assert.ok(record?.port);
	assert.deepEqual(record.witness, { version: 1, contextId: "renderer-context-42", page: "classroom" });
	assert.deepEqual(await respond(record.port, nonce), { version: 1, op: "context", nonce, contextId: "renderer-context-42" });
	const closed = once(record.port, "close", { signal: AbortSignal.timeout(1_000) });
	record.port.postMessage({ version: 1, op: "enter", nonce });
	await closed;
	assert.deepEqual(f.navigation, []);
});

test("if the live realm changes or presents a wrong or open-ended command the private preload closes without navigation", async t => {
	for (const op of ["changed", "wrong", "extra"]) {
		const f = isolatedPreloadFixture(t, boot, "renderer-context-43");
		const record = f.sent[0];
		assert.ok(record?.port);
		await respond(record.port, nonce);
		if (op === "changed") f.location.href = origin + boot + "#changed";
		const closed = once(record.port, "close", { signal: AbortSignal.timeout(1_000) });
		record.port.postMessage({ version: 1, op: "enter", nonce: op === "wrong" ? "cc".repeat(32) : nonce,
			...(op === "extra" ? { destination: lesson } : {}),
		});
		await closed;
		assert.deepEqual(f.navigation, []);
	}
});

test("a missing context, subframe, or noncanonical page cannot announce a native witness", t => {
	const closed = [
		isolatedPreloadFixture(t, boot, undefined),
		isolatedPreloadFixture(t, boot, "subframe", false),
		isolatedPreloadFixture(t, boot + "?extra", "renderer-context-44"),
		isolatedPreloadFixture(t, "/api/chat", "renderer-context-45"),
		isolatedPreloadFixture(t, boot, "renderer-context-46", true, true),
		isolatedPreloadFixture(t, boot, "renderer-context-47", true, false, false),
		isolatedPreloadFixture(t, boot, "renderer-context-48", true, false, true, false),
	];
	for (const f of closed) assert.deepEqual(f.sent, []);
});
