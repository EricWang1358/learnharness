import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import test, { type TestContext } from "node:test";
import { completeLegacyFirstRunChoice } from "../src/server/legacy-first-run-flow.ts";

const target = "io.github.ericwang1358.learnharness.dsh";
const inspect = '{"version":1,"op":"inspect"}\n';
const skip = '{"version":1,"op":"skip"}\n';
const control = new URL("../src/server/legacy-first-run-control.ts", import.meta.url).href;
const reply = (fields: object) => JSON.stringify({ version: 1, ...fields }) + "\n";

async function fixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "lh-private-first-run-")));
	const stop: Array<() => Promise<unknown>> = [];
	t.after(async () => {
		await Promise.all(stop.map(reap => reap()));
		await rm(root, { recursive: true, force: true });
	});
	const profile = join(root, target, "learning-profile");
	await mkdir(profile, { recursive: true });
	return { root, profile, slot: join(profile, "legacy-archive"), stop };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Mode = "allow" | "once" | "untouched" | "denied" | "bad-path" | "broken"
	| "changed-epoch" | "lost-before-publish" | "wait-before-publish" | "lost-reply";

function launch({ root, stop }: Fixture, mode: Mode = "allow") {
	// This is a test-only caller, isolated from the real owner/profile.
	// A separate native-transport stand-in drives revocation via Node IPC.
	const source = `
		import {join} from "node:path";
		import {servePrivateFirstRunControl} from ${JSON.stringify(control)};
		const mode = ${JSON.stringify(mode)};
		const profile = join(process.cwd(), ${JSON.stringify(target)}, "learning-profile");
		const revoked = new AbortController();
		process.once("disconnect", () => revoked.abort());
		const epoch = Symbol("fixture lease");
		let checks = 0;
		const owner = {
			closed: revoked.signal,
			confirmProfile: async () => {
				++checks;
				if (mode === "untouched") {
					process.stderr.write("unexpected profile authority access");
					return undefined;
				}
				if (mode === "bad-path") return {profile: process.cwd(), epoch};
				if (mode === "broken") throw new Error("synthetic owner exception");
				if (mode === "denied" || (mode === "lost-before-publish" && checks === 3)) return undefined;
				if (mode === "changed-epoch" && checks === 3) return {profile, epoch: Symbol("replacement lease")};
				if (mode === "wait-before-publish" && checks === 3) {
					process.send("before publish");
					return new Promise(() => {});
				}
				if (mode === "lost-reply" && checks === 4) revoked.abort();
				return {profile, epoch};
			},
		};
		const pending = servePrivateFirstRunControl(process.stdin, owner);
		if (mode === "once" && await servePrivateFirstRunControl(process.stdin, owner) !== undefined) {
			process.stderr.write("duplicate consumption");
		}
		process.send("listening");
		const line = await pending;
		if (line !== undefined) process.stdout.write(line);
		if (process.connected) process.disconnect();
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
		cwd: root,
		env: {
			NODE_ENV: "test", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
			WINDIR: process.env.WINDIR, HOME: root, USERPROFILE: root, APPDATA: root,
			LOCALAPPDATA: root, TMP: root, TEMP: root, TMPDIR: root,
		},
		stdio: ["pipe", "pipe", "pipe", "ipc"],
		windowsHide: true,
	});
	const { stdin: input, stdout: output, stderr: diagnostics } = child;
	assert(input && output && diagnostics);
	let stdout = "";
	let stderr = "";
	output.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
	diagnostics.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
	input.on("error", () => {}); // The reader can end the pipe after a deadline.

	const ready = once(child, "message", { signal: AbortSignal.timeout(10_000) }).then(([event]) => {
		assert.equal(event, "listening");
	});
	// A parent-initiated IPC disconnect may omit the aggregate close event.
	// Wait for the owned child to exit and both actual output pipes to drain.
	const done = Promise.all([
		once(child, "exit"), finished(output, { cleanup: true }), finished(diagnostics, { cleanup: true }),
	]).then(([exit]) => exit);
	void ready.catch(() => {});
	void done.catch(() => {});
	stop.push(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await done.catch(() => {});
	});
	return {
		child,
		input,
		ready,
		async result() {
			const [code, signal] = await done;
			assert.equal(signal, null);
			assert.equal(code, 0);
			assert.equal(stderr, "");
			return stdout;
		},
	};
}

async function send(f: Fixture, raw: string | Buffer, mode?: Mode) {
	const runner = launch(f, mode);
	await runner.ready;
	runner.input.end(raw);
	return runner.result();
}

test("inspect is read-only and a separately authorized repeat of explicit skip does not replace the slot", async t => {
	const f = await fixture(t);
	assert.equal(await send(f, inspect), reply({ op: "state", state: "undecided" }));
	assert.deepEqual(await readdir(f.profile), []);
	const runner = launch(f, "once");
	await runner.ready;
	runner.input.write(skip.slice(0, 13));
	runner.input.end(skip.slice(13)); // One complete request across fragmented reads.
	assert.equal(await runner.result(), reply({ op: "skipped", changed: true }));
	const before = await stat(f.slot);
	assert.equal(await send(f, inspect), reply({ op: "state", state: "skipped" }));
	assert.equal(await send(f, skip), reply({ op: "skipped", changed: false }));
	assert.equal(await readFile(f.slot, "utf8"), '{"kind":"skipped","version":1}\n');
	assert.equal((await stat(f.slot)).ino, before.ino);
	assert.deepEqual(await readdir(f.profile), ["legacy-archive"]);
});

test("unknown, duplicate, truncated, noncanonical and oversized frames never touch profile authority", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	for (const packet of [
		"", skip.slice(0, -1), skip.slice(0, -5), skip + inspect, skip + "\n",
		'{"op":"skip","version":1}\n',
		'{"version":1,"op":"skip","op":"skip"}\n',
		'{"version":1,"op":"skip","profile":"ignored"}\n',
		'{"version":1,"op":"inspect","file":"ignored"}\n',
		'{"version":1,"op":"import"}\n', '{"version":2,"op":"skip"}\n',
		Buffer.from([255, 10]), Buffer.alloc(65, 32),
	]) {
		assert.equal(await send(f, packet, "untouched"), reply({ op: "error", code: "invalid-request" }));
	}
	assert.deepEqual(await readdir(f.profile), []);
});

test("a request without EOF or a hung pre-publish verifier cannot exceed the deadline or commit", { timeout: 16_000 }, async t => {
	const open = await fixture(t);
	const hung = await fixture(t);
	const a = launch(open, "untouched");
	const b = launch(hung, "wait-before-publish");
	await Promise.all([a.ready, b.ready]);
	const paused = once(b.child, "message", { signal: AbortSignal.timeout(6_000) });
	a.input.write(skip); // Keep the request pipe open.
	b.input.end(skip);
	const [event] = await paused;
	assert.equal(event, "before publish");
	assert.deepEqual(await Promise.all([a.result(), b.result()]), ["", ""]);
	assert.deepEqual(await readdir(open.profile), []);
	assert.deepEqual(await readdir(hung.profile), []);
});

test("absent authority, wrong fixed path and verifier exceptions report only a fixed denial", async t => {
	const f = await fixture(t);
	for (const mode of ["denied", "bad-path", "broken"] as const) {
		for (const frame of [inspect, skip]) {
			assert.equal(await send(f, frame, mode), reply({ op: "error", code: "lease-unavailable" }));
		}
	}
	assert.deepEqual(await readdir(f.profile), []);
});

test("a renewed or lost lease before publication does not own even the same path", async t => {
	const f = await fixture(t);
	for (const mode of ["changed-epoch", "lost-before-publish"] as const) {
		assert.equal(await send(f, skip, mode), reply({ op: "error", code: "lease-unavailable" }));
		assert.deepEqual(await readdir(f.profile), []);
	}
	assert.equal(await send(f, inspect), reply({ op: "state", state: "undecided" }));
});

test("closing the distinct owner channel releases a hung pre-publish check and cleans the stage", { timeout: 14_000 }, async t => {
	const f = await fixture(t);
	const runner = launch(f, "wait-before-publish");
	await runner.ready;
	const paused = once(runner.child, "message", { signal: AbortSignal.timeout(6_000) });
	runner.input.end(skip);
	const [event] = await paused;
	assert.equal(event, "before publish");
	const files = await readdir(f.profile);
	assert.equal(files.length, 1);
	assert.match(files[0]!, /^\.legacy-archive\.tmp-/);
	runner.child.disconnect();
	assert.equal(await runner.result(), "");
	assert.deepEqual(await readdir(f.profile), []);
});

test("a lost receipt after publication is resolved by fresh read-only inspect, without replay", async t => {
	const f = await fixture(t);
	assert.equal(await send(f, skip, "lost-reply"), "");
	const before = await stat(f.slot);
	assert.equal(await send(f, inspect), reply({ op: "state", state: "skipped" }));
	assert.equal(await readFile(f.slot, "utf8"), '{"kind":"skipped","version":1}\n');
	assert.equal((await stat(f.slot)).ino, before.ino);
});

test("inspect reports a pre-existing imported decision but skip cannot replace it", async t => {
	const f = await fixture(t);
	const source = join(f.root, "old-synthetic-profile", "data");
	await mkdir(join(source, "chats"), { recursive: true });
	const chat = join(source, "chats", "old_lesson.json");
	const createdAt = "2026-12-13T00:00:00.000Z";
	const synthetic = JSON.stringify({
		id: "old_lesson", title: "Synthetic lesson", createdAt, updatedAt: createdAt,
		messages: [{ id: "fixture_user", role: "user", timestamp: Date.parse(createdAt), content: "Fixture only." }],
	});
	await writeFile(chat, synthetic);
	// Arrange a pre-existing archive entirely outside the adapter. No child
	// protocol frame can select import or learn the synthetic source path.
	assert.deepEqual(await completeLegacyFirstRunChoice(
		{ forkProfileDir: f.profile, verifyFirstRun: () => true },
		{ kind: "import", sourceDataDir: source, verifySourceClosed: () => true },
	), { state: "imported", changed: true });
	const before = await readFile(f.slot);
	assert.equal(await send(f, inspect), reply({ op: "state", state: "imported" }));
	assert.equal(await send(f, skip), reply({ op: "error", code: "choice-conflict" }));
	assert.deepEqual(await readFile(f.slot), before);
	assert.equal(await readFile(chat, "utf8"), synthetic);
});

test("an unavailable prior slot is not rewritten and no raw error is returned", async t => {
	const f = await fixture(t);
	const previous = "invalid synthetic decision";
	await writeFile(f.slot, previous);
	for (const frame of [inspect, skip]) {
		assert.equal(await send(f, frame), reply({ op: "error", code: "state-unavailable" }));
	}
	assert.equal(await readFile(f.slot, "utf8"), previous);
});
