import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
	completeLegacyFirstRunChoice, inspectLegacyFirstRunChoice,
	type LegacyFirstRunAuthority,
} from "../../src/server/legacy-first-run-flow.ts";
import {
	LegacyFirstRunImportError, readLegacyFirstRunArchive, runLegacyFirstRunImport,
} from "../../src/server/legacy-first-run-import.ts";

const skip = { kind: "skip" } as const;
const slot = "legacy-archive";
const skipV1 = '{"kind":"skipped","version":1}\n';
const exec = promisify(execFile);
const flow = new URL("../../src/server/legacy-first-run-flow.ts", import.meta.url).href;
const route = new URL("../../app/api/legacy-archive/route.ts", import.meta.url).href;
const date = "2026-12-13T00:00:00.000Z";

function code(expected: LegacyFirstRunImportError["code"]) {
	return (error: unknown) => error instanceof LegacyFirstRunImportError && error.code === expected;
}

async function fixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "lh-first-choice-")));
	t.after(async () => { await rm(root, { recursive: true, force: true }); });
	const profile = join(root, "fork-profile");
	const source = join(root, "old-profile", "data");
	const chat = join(source, "chats", "old_chat.json");
	await mkdir(profile);
	await mkdir(join(source, "chats"), { recursive: true });
	await writeFile(chat, JSON.stringify({
		id: "old_chat", title: "Synthetic lesson", createdAt: date, updatedAt: date, messages: [
			{ id: "old_input", role: "user", timestamp: Date.parse(date), content: "Keep me in the read-only archive." },
		],
	}));
	const authority: LegacyFirstRunAuthority = { forkProfileDir: profile, verifyFirstRun: () => true };
	const choice = { kind: "import", sourceDataDir: source, verifySourceClosed: () => true } as const;
	return { root, profile, source, chat, choice, authority, decision: join(profile, slot) };
}

test("the old skip probe is zero-IO; explicit native skip commits once without touching source authority", async t => {
	const { profile, chat, choice, authority, decision } = await fixture(t);
	const oldBytes = await readFile(chat);
	const oldDryRun = {
		kind: "skip" as const,
		get forkProfileDir(): string { throw new Error("the old probe must never read a target"); },
		get sourceDataDir(): string { throw new Error("the old probe must never read a source"); },
	};
	assert.deepEqual(await runLegacyFirstRunImport(oldDryRun), { status: "skipped" });
	assert.deepEqual(await readdir(profile), []);
	assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state: "undecided" });

	const otherStage = join(profile, ".legacy-archive.tmp-00000000-0000-0000-0000-000000000000");
	await writeFile(otherStage, "another transaction's private remainder", { mode: 0o600 });
	const chosenSkip = {
		...skip,
		get sourceDataDir(): string { throw new Error("skip must not touch any source field"); },
		get verifySourceClosed(): never { throw new Error("skip must not ask about a source process"); },
	};
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, chosenSkip), { state: "skipped", changed: true });
	assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state: "skipped" });
	assert.equal(readLegacyFirstRunArchive(profile), undefined);
	assert.equal(await readFile(decision, "utf8"), skipV1);
	assert.deepEqual(await readFile(chat), oldBytes);
	assert.equal(await readFile(otherStage, "utf8"), "another transaction's private remainder");
	if (process.platform !== "win32") assert.equal((await stat(decision)).mode & 0o077, 0);
	const inode = (await stat(decision)).ino;
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, skip), { state: "skipped", changed: false });
	await assert.rejects(completeLegacyFirstRunChoice(authority, {
		...choice, sourceDataDir: join(profile, "does-not-exist"),
		verifySourceClosed: () => assert.fail("a prior skip must block import before opening any source"),
	}), code("choice-conflict"));
	assert.equal((await stat(decision)).ino, inode);
	assert.deepEqual(await readFile(chat), oldBytes);
});

test("import commit is readable on restart, with idempotent same-source and no path back to skip", async t => {
	const { root, profile, chat, choice, authority, decision } = await fixture(t);
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, choice), { state: "imported", changed: true });
	const first = await readFile(decision);
	assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state: "imported" });
	assert.equal(readLegacyFirstRunArchive(profile)?.payload.lessons[0]?.id, "old_chat");
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, choice), { state: "imported", changed: false });
	await assert.rejects(completeLegacyFirstRunChoice(authority, skip), code("choice-conflict"));
	const other = join(root, "other-source");
	await mkdir(other);
	await assert.rejects(completeLegacyFirstRunChoice(authority, { ...choice, sourceDataDir: other }), code("different-archive"));
	await writeFile(chat, (await readFile(chat, "utf8")).replace("Synthetic lesson", "An updated source"));
	await assert.rejects(completeLegacyFirstRunChoice(authority, choice), code("different-archive"));
	await mkdir(join(profile, "data")); // The completed choice survives normal desktop activation.
	assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state: "imported" });
	assert.deepEqual(await readFile(decision), first);
});

test("no first-run authority, no closed legacy source, active profile and corrupted decisions fail closed", async t => {
	const { profile, choice, authority, decision } = await fixture(t);
	for (const selection of [skip, choice]) {
		await assert.rejects(completeLegacyFirstRunChoice({ ...authority, verifyFirstRun: () => false }, selection), code("first-run-not-owned"));
		let grants = 0;
		await assert.rejects(completeLegacyFirstRunChoice({
			...authority, verifyFirstRun: () => ++grants === 1,
		}, selection), code("first-run-not-owned"));
		assert.equal(grants, 2);
		assert.deepEqual(await readdir(profile), []);
	}
	await assert.rejects(completeLegacyFirstRunChoice(authority, { ...choice, verifySourceClosed: () => false }), code("source-not-closed"));
	assert.deepEqual(await readdir(profile), []);
	const live = join(profile, "data");
	await mkdir(live);
	assert.throws(() => inspectLegacyFirstRunChoice(profile), code("target-not-empty"));
	assert.equal(readLegacyFirstRunArchive(profile), undefined); // Not a first-run check.
	for (const selection of [skip, choice]) {
		await assert.rejects(completeLegacyFirstRunChoice(authority, selection), code("target-not-empty"));
	}
	assert.deepEqual(await readdir(profile), ["data"]);
	await rm(live, { recursive: true });
	for (const selection of [skip, choice]) {
		let checks = 0;
		await assert.rejects(completeLegacyFirstRunChoice({
			...authority, verifyFirstRun: () => {
				if (++checks === 2) mkdirSync(live); // Live initialization appeared during our stage.
				return true;
			},
		}, selection), code("target-not-empty"));
		assert.deepEqual(await readdir(profile), ["data"]);
		await rm(live, { recursive: true });
	}
	for (const invalid of [
		'{"kind":"skipped","version":99}\n',
		'{"kind":"skipped","version":1,"sourceDataDir":"forbidden"}\n',
		'{"kind":"skipped","kind":"skipped","version":1}\n',
		'{"kind":"skipped","version":1',
	]) {
		await writeFile(decision, invalid);
		assert.throws(() => inspectLegacyFirstRunChoice(profile), code("archive-invalid"));
		assert.throws(() => readLegacyFirstRunArchive(profile), code("archive-invalid"));
		for (const selection of [skip, choice]) {
			await assert.rejects(completeLegacyFirstRunChoice(authority, selection), code("archive-invalid"));
		}
		assert.equal(await readFile(decision, "utf8"), invalid);
	}
});

test("an interrupted native skip remains undecided; after restart the slot, not the stage, owns the choice", async t => {
	const { profile, authority, decision } = await fixture(t);
	const stopped = `
		import {completeLegacyFirstRunChoice} from ${JSON.stringify(flow)};
		let checks = 0;
		await completeLegacyFirstRunChoice({ forkProfileDir: process.argv[1], verifyFirstRun: () => {
			if (++checks === 2) process.exit(73);
			return true;
		}}, {kind:"skip"});
	`;
	await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", stopped, profile], { timeout: 8_000 }),
		error => (error as { code: number }).code === 73);
	const [stage] = await readdir(profile);
	assert.match(stage ?? "", /^\.legacy-archive\.tmp-/);
	assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state: "undecided" });
	assert.equal(readLegacyFirstRunArchive(profile), undefined);
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, skip), { state: "skipped", changed: true });
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, skip), { state: "skipped", changed: false });
	assert.equal(await readFile(decision, "utf8"), skipV1);
	assert.deepEqual((await readdir(profile)).sort(), [stage, slot]);

	// Simulate a stop after the publication link but before cleaning its
	// own alias. Both paths still identify a complete canonical decision.
	const leftover = join(profile, ".legacy-archive.tmp-00000000-0000-0000-0000-000000000001");
	await link(decision, leftover);
	assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state: "skipped" });
	assert.equal(readLegacyFirstRunArchive(profile), undefined);
	assert.deepEqual(await completeLegacyFirstRunChoice(authority, skip), { state: "skipped", changed: false });
	assert.equal(await readFile(leftover, "utf8"), skipV1);
});

test("both import-wins and skip-wins are create-only in real independent processes", { timeout: 25_000 }, async t => {
	const program = `
		import {completeLegacyFirstRunChoice} from ${JSON.stringify(flow)};
		import {existsSync, writeFileSync, readdirSync} from "node:fs";
		import {join} from "node:path";
		import {setTimeout as wait} from "node:timers/promises";
		const [,mode,wins,profile,source,gate] = process.argv;
		let checks = 0;
		const authority = {forkProfileDir: profile, verifyFirstRun: async () => {
			if (++checks === 1) return true;
			writeFileSync(join(gate,mode), "both staged");
			for(let n=0; n<200; n++) {
				if(readdirSync(gate).length === 2 &&
					(mode === wins || existsSync(join(profile, "legacy-archive")))) return true;
				await wait(15);
			}
			return false;
		}};
		const choice = mode === "skip" ? {kind:"skip"} : {kind:"import",sourceDataDir:source,verifySourceClosed:() => true};
		try { console.log(JSON.stringify(await completeLegacyFirstRunChoice(authority,choice))); }
		catch(error) { console.log(JSON.stringify({error:error.code})); }
	`;
	for (const wins of ["import", "skip"]) await t.test(`${wins} claims the only slot`, async caseTest => {
		const { root, profile, source, chat, decision, authority, choice } = await fixture(caseTest);
		const gate = join(root, "synthetic-process-barrier");
		const previous = await readFile(chat);
		await mkdir(gate);
		const outcomes = await Promise.all(["import", "skip"].map(mode => exec(process.execPath,
			["--input-type=module", "-e", program, mode, wins, profile, source, gate], { timeout: 10_000 })));
		const state = wins === "import" ? "imported" : "skipped";
		const index = wins === "import" ? 0 : 1;
		assert.deepEqual(JSON.parse(outcomes[index]!.stdout), { state, changed: true });
		assert.deepEqual(JSON.parse(outcomes[1 - index]!.stdout), { error: "choice-conflict" });
		assert.deepEqual(inspectLegacyFirstRunChoice(profile), { state });
		assert.deepEqual(await readdir(profile), [slot]);
		const result = await readFile(decision);
		assert.deepEqual(await completeLegacyFirstRunChoice(authority, state === "imported" ? choice : skip), { state, changed: false });
		assert.deepEqual(await readFile(decision), result);
		assert.deepEqual(await readFile(chat), previous);
	});
});

test("the existing guarded GET sees an explicit skip only as no archive, not a new HTTP operation", async t => {
	const { profile, authority, decision } = await fixture(t);
	await completeLegacyFirstRunChoice(authority, skip);
	const script = join(profile, "synthetic-skip-reader.mjs");
	await writeFile(script, `
		import * as route from ${JSON.stringify(route)};
		const host = "127.0.0.1:8295";
		const req = new Request("http://" + host + "/api/legacy-archive", {headers:{
			host,"x-learnharness-desktop":process.env.LH_DESKTOP_API_SECRET
		}});
		const result = await route.GET(req);
		process.send({status:result.status,page:await result.json(),canPost:typeof route.POST === "function",
			cache:result.headers.get("cache-control")}, () => process.disconnect());
	`);
	const child = spawn(process.execPath, [script], {
		stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
		env: { NODE_ENV: "production", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: profile,
			HOSTNAME: "127.0.0.1", PORT: "8295", LH_TAURI_SERVICE_BRIDGE: "1", LH_DESKTOP_SERVER: "1",
			LH_DESKTOP_API_SECRET: "6f".repeat(32), LH_DATA_DIR: join(profile, "data"), LH_AUTH_FILE: join(profile, "auth.json") },
	});
	const stopped = once(child, "exit", { signal: AbortSignal.timeout(7_000) });
	const received = once(child, "message", { signal: AbortSignal.timeout(7_000) });
	try {
		assert.deepEqual((await Promise.race([received, stopped.then(() => assert.fail("reader exited before responding"))]))[0], {
			status: 200, page: { state: "missing" }, canPost: false, cache: "private, no-store",
		});
		assert.equal((await stopped)[0], 0);
		assert.equal(await readFile(decision, "utf8"), skipV1);
	} finally { if (child.exitCode === null) child.kill(); }
});
