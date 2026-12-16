import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Agent, AgentHandle } from "@deepseek-ai/dsh-agent";
import { loadLayeredEnv } from "@deepseek-ai/dsh-app-boot";
import type { Context, Fiber } from "@deepseek-ai/cordis";
import { runProfile } from "@deepseek-ai/dsh/profile-boot";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SESSION_FORMAT_VERSION, SessionId, type SessionEvent, type SessionLogOffset } from "@deepseek-ai/dsh-session";
import { JsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";
import type {} from "@deepseek-ai/dsh-tool-present/types";
import { tutorFixture } from "../../tests/dsh/upstream.ts";
import type { DshMarkdownLookup } from "../../src/core/contracts/dsh-classroom.ts";
import { nativeMarkdownCitation } from "./markdown-artifact.ts";
import { protectedCourseTools, type PrivateCourseTools } from "./private-course-tools.ts";

const mode = "--private-writer-cut-fixture";
const course = SessionId("chat_writer_1234abcd");
const peer = SessionId("chat_peer_1234abcd");
const inputId = "msg_synthetic_writer_cut";
const noteName = "one-note.md";
const note = "# 二叉树\n\n按边数树高。\n";
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const selection = { provider: "classroom", model: "tutor" };
const plan = [
	{ name: "write", input: { file_path: noteName, content: note } },
	{ name: "present", input: { files: [{ path: noteName }] } },
	"The note is ready.",
] as const;

type TrackerContract = NonNullable<ConstructorParameters<typeof JsonlSessionPersistence>[2]>;
type Writer = ReturnType<TrackerContract["adopt"]>;
type Fresh = { id: SessionId; cwd: string; writers: Writer[] };
type ObjectCtor = new (label: string) => TrackerContract;

// Test-only internal RC ABI, but emitted as a standard, hash-checked ESM
// before launch. There is no TypeScript loader or compiler in the child.
async function trackedJsonl() {
	const emittedTracker = process.argv[3];
	assert.ok(emittedTracker && isAbsolute(emittedTracker) && await realpath(emittedTracker) === emittedTracker);
	assert.equal(digest(await readFile(emittedTracker)),
		"9e885f7b8d1f018ed1df93c137d517ab212a358291a04ae3bf5b75348047287f");
	const source: unknown = await import(pathToFileURL(emittedTracker).href);
	assert.ok(source && typeof source === "object" && "JsonlBackendTracker" in source && typeof source.JsonlBackendTracker === "function");
	const Stock = source.JsonlBackendTracker as ObjectCtor;
	for (const method of ["adopt", "release", "install"]) assert.ok(Object.hasOwn(Stock.prototype, method));

	class ObservedTracker extends Stock {
		private readonly creation = new AsyncLocalStorage<Fresh>();
		private readonly retained = new Map<SessionId, Writer>();
		readAdoptions = 0;
		writeAdoptions = 0;
		released = 0;

		fresh<T>(scope: Fresh, run: () => Promise<T>) {
			return this.creation.run(scope, run);
		}

		override adopt(handle: Writer): Writer {
			const accepted = super.adopt(handle);
			if (accepted.access !== "write") {
				this.readAdoptions++;
				return accepted;
			}
			this.writeAdoptions++;
			const scope = this.creation.getStore();
			if (scope) {
				scope.writers.push(accepted);
				if (scope.id === accepted.id && scope.cwd === accepted.header.cwd && accepted === handle &&
					accepted.header.version === SESSION_FORMAT_VERSION && accepted.inheritedEventCount === 0 &&
					!accepted.header.isSeeded && !accepted.header.parentSession && !accepted.header.origin) {
					this.retained.set(accepted.id, accepted);
				}
			}
			return accepted;
		}

		override release(handle: Writer, materialized: boolean) {
			super.release(handle, materialized);
			if (this.retained.get(handle.id) === handle) {
				this.retained.delete(handle.id);
				this.released++;
			}
		}

		current(id: SessionId) { return this.retained.get(id); }
	}
	return new ObservedTracker("synthetic-course-writer");
}

type Tracker = Awaited<ReturnType<typeof trackedJsonl>>;
let mounted: { tracker: Tracker; backend: JsonlSessionPersistence } | undefined;

// The private fixture profile mounts this exact provider only. Use the
// original tracker.install to route stock session/event and session/disposed.
export async function apply(ctx: Context, config: { root: string }) {
	const tracker = await trackedJsonl();
	let service!: Fiber;
	ctx.effect(function* () {
		yield tracker.install(ctx);
		service = ctx.plugin({
			name: "stock-jsonl-with-isolated-writer-observation",
			apply(provider: Context) {
				if (mounted) throw new Error("Duplicate synthetic persistence service");
				// Compression intentionally omitted: the actual default is zstd.
				const backend = new JsonlSessionPersistence(provider, { root: config.root }, tracker);
				mounted = { backend, tracker };
			},
		});
		yield service.dispose;
	}, "private write observation");
	await service.await();
}

type Lane = { handle: AgentHandle; scope: PrivateCourseTools; cwd: string; rows: SessionEvent[]; overflow(): boolean };
type Cut = Readonly<{
	agent: Agent; writer: Writer; through: SessionLogOffset; turn: number; cwd: string;
	binding: symbol; owner: AbortSignal;
}>;

// This receipt path has no store handle opening, stat, live-query or cold
// scan. The callback exists only to count exact barrier attempts in this test.
async function certifyCut(
	ctx: Context, tracker: Tracker, lane: Lane, cut: Cut, lookup: DshMarkdownLookup, barrier: () => void,
) {
	const { agent, writer } = cut;
	const { session } = agent;
	const matches = () => Object.isFrozen(cut) && !cut.owner.aborted && !lane.overflow() &&
		ctx.sessionPersistence.identity === cut.binding && ctx.sessions.get(session.id) === session &&
		ctx.agents.get(session.id) === agent && lane.handle.agent === agent && agent.status === "idle" &&
		lookup.sessionId === session.id && cut.cwd === lane.cwd && session.header.cwd === cut.cwd &&
		tracker.current(session.id) === writer && writer.access === "write" && writer.id === session.id &&
		writer.header.id === session.header.id && writer.header.createdAt === session.header.createdAt &&
		writer.header.cwd === session.header.cwd && writer.header.agentPreset === session.header.agentPreset &&
		writer.closeCompletion === undefined && session.seq === cut.through;
	try {
		if (!matches()) return;
		const rows = lane.rows.slice();
		const end = rows.at(-1);
		if (rows.some((event, i) => i > 0 && event.seq !== rows[i - 1]!.seq + 1) ||
			end?.type !== "turn/end" || end.seq + 1 !== cut.through || end.data.turn !== cut.turn ||
			end.data.reason.kind !== "completed") return;
		const citation = nativeMarkdownCitation({ session: session.header, inheritedEventCount: 0, events: rows }, lookup, cut.cwd);
		if (!citation || citation.turn !== cut.turn) return;
		barrier();
		await writer.drainLive();
		if (!matches()) return;
		await writer.flush({ signal: cut.owner });
		if (!matches()) return;
		return Object.freeze({ citation, through: cut.through });
	} catch { /* Changed owner/turn and native storage errors are not durable receipts. */ }
}

async function isolated() {
	let phase = "profile";
	let host: Awaited<ReturnType<typeof runProfile>> | undefined;
	const handles = new Set<AgentHandle>();
	try {
		host = await runProfile({ environment: loadLayeredEnv("dsh"), profile: "web",
			args: ["--host", "127.0.0.1", "--port", "0", "--no-open"], patchFiles: [] });
		const { ctx } = host;
		phase = "binding";
		assert.ok(mounted);
		const { backend, tracker } = mounted;
		assert.equal(ctx.sessionPersistence.identity, backend.identity);
		assert.equal(tracker.readAdoptions, 0);
		const cwd = await realpath(process.cwd());
		const owned = protectedCourseTools(ctx, cwd);
		const preset = (await ctx.agentPresets.resolve()).id;
		const options = await ctx.llm.resolveCallConfig(selection);

		async function fresh(id: SessionId, capture: boolean): Promise<Lane> {
			const scope = await owned.prepare(id, false);
			const rows: SessionEvent[] = [];
			let bytes = 0;
			let oversized = false;
			const create = () => ctx.agents.create({
				sessionId: id, meta: { cwd: scope.path, agentPreset: preset }, agentOptions: options,
				setup: async (child, agent) => {
					await ctx.agentPresets.mount(child, preset);
					scope.configure(child, []);
					scope.bind(child, agent, []);
					owned.bind(agent, scope);
					child.on("session/event", (session, event) => {
						if (session !== agent.session || oversized) return;
						bytes += Buffer.byteLength(JSON.stringify(event), "utf8");
						if (rows.length >= 128 || bytes > 256 * 1024) { oversized = true; rows.length = 0; return; }
						rows.push(event);
					});
				},
			});
			const handoff = { id, cwd: scope.path, writers: [] as Writer[] };
			const handle = capture ? await tracker.fresh(handoff, create) : await create();
			handles.add(handle);
			if (capture) {
				assert.equal(handoff.writers.length, 1);
				assert.equal(tracker.current(id), handoff.writers[0]);
			} else {
				assert.equal(tracker.current(id), undefined);
			}
			const { agent } = handle;
			agent.model.select(selection);
			assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name).sort(), ["present", "write"]);
			return { handle, scope, cwd: scope.path, rows, overflow: () => oversized };
		}

		phase = "fresh-writer";
		const lane = await fresh(course, true);
		const unused = await fresh(peer, false);
		const agent = lane.handle.agent;
		const writer = tracker.current(course);
		assert.ok(writer);
		assert.equal(tracker.writeAdoptions, 2, "both SDK agents have writers, but only the explicitly fresh owned one is observable");
		const owner = new AbortController();
		const message = createUserMessage({ source: { kind: "user", learnharnessInputId: inputId },
			content: [{ type: "text", text: "Write and present the one synthetic teaching note." }] });
		let turn: number | undefined;
		const off = agent.ctx.on("agent/inbox/claimed", input => {
			if (input.agent === agent && input.message.id === message.id) {
				turn = input.turn;
				lane.scope.claim(message.id, input.turn);
			}
		});
		phase = "single-course-send";
		lane.scope.begin(message.id, true);
		try {
			agent.followup(message);
			await agent.whenIdle();
		} finally {
			lane.scope.end();
			await off();
		}
		assert.ok(turn && !lane.overflow());
		const final = lane.rows.findLast(e => e.type === "assistant/message" && e.data.turn === turn && !e.data.interrupted);
		assert.ok(final?.type === "assistant/message");
		assert.equal(final.data.message.content.map(block => block.type === "text" ? block.text : "").join(""), plan[2]);
		assert.equal(lane.rows.filter(event => event.type === "deliverables/presented").length, 1);
		assert.equal(await readFile(join(lane.cwd, noteName), "utf8"), note);
		const lookup = { sessionId: course, inputId, replyId: final.data.message.id, view: "managed-dsh" as const };
		const cut = Object.freeze({ agent, writer, through: agent.session.seq, turn, cwd: lane.cwd, binding: backend.identity, owner: owner.signal });
		let barriers = 0;
		const signalBarrier = () => { barriers++; };

		phase = "owned-cut";
		const receipt = await certifyCut(ctx, tracker, lane, cut, lookup, signalBarrier);
		assert.ok(receipt);
		assert.equal(receipt.through, cut.through);
		assert.equal(receipt.citation.sha256, digest(note));
		assert.equal(barriers, 1);

		phase = "default-zstd-physical";
		// Independently witness a nonempty physical generation by filesystem
		// metadata only. This does not reopen/decode the journal or assert its
		// cold bytes; the semantic cut comes from original routing + barrier.
		const runtimeHome = process.env.DSH_HOME;
		assert.ok(runtimeHome);
		const journals = join(runtimeHome, "writer-cut-sessions");
		const buckets = await readdir(journals, { withFileTypes: true });
		const seen = [];
		for (const bucket of buckets) {
			if (!bucket.isDirectory()) continue;
			const dir = join(journals, bucket.name, course);
			const members = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return [];
				throw error;
			});
			const names = members.filter(file => /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/u.test(file));
			for (const name of names) seen.push(join(dir, name));
		}
		assert.equal(seen.length, 1);
		const file = seen[0]!;
		assert.ok(file.endsWith("session.v" + SESSION_FORMAT_VERSION + ".jsonl.zstd"));
		const info = await lstat(file);
		assert.ok(info.isFile() && info.size > 0 && await realpath(file) === file);

		phase = "cross-owner-negative";
		const revoked = new AbortController();
		revoked.abort();
		assert.equal(await certifyCut(ctx, tracker, lane, { ...cut }, lookup, signalBarrier), undefined, "not a frozen cut");
		assert.equal(await certifyCut(ctx, tracker, lane, cut, { ...lookup, sessionId: peer }, signalBarrier), undefined);
		assert.equal(await certifyCut(ctx, tracker, unused, cut, lookup, signalBarrier), undefined, "peer has no retained writer grant");
		assert.equal(await certifyCut(ctx, tracker, lane, Object.freeze({ ...cut, binding: Symbol() }), lookup, signalBarrier), undefined);
		assert.equal(await certifyCut(ctx, tracker, lane, Object.freeze({ ...cut, owner: revoked.signal }), lookup, signalBarrier), undefined);
		assert.equal(barriers, 1);

		phase = "late-turn-negative";
		const pending = certifyCut(ctx, tracker, lane, cut, lookup, signalBarrier);
		// Append one legitimate empty diagnostic turn through the real Session
		// API before the barrier returns. This makes no second model request.
		agent.session.append("turn/start", { turn: turn + 1 });
		agent.session.append("turn/end", { turn: turn + 1, reason: { kind: "completed" } });
		assert.equal(await pending, undefined);
		assert.equal(barriers, 2);

		phase = "release-negative";
		await lane.handle.dispose();
		handles.delete(lane.handle);
		assert.ok(writer.closeCompletion, "the SDK disposal listener has closed the original writer");
		await writer.closeCompletion;
		assert.equal(tracker.current(course), undefined);
		assert.equal(tracker.released, 1);
		assert.equal(ctx.sessions.get(course), undefined);
		assert.equal(await certifyCut(ctx, tracker, lane, cut, lookup, signalBarrier), undefined);
		assert.equal(barriers, 2);
		await unused.handle.dispose();
		handles.delete(unused.handle);
		assert.equal(tracker.readAdoptions, 0, "neither the receipt nor the SDK's observed fixture opened a reader");
		await host.shutdown.shutdown(0);
		console.log("writer-cut=verified");
	} catch {
		console.error("writer-cut=blocked:" + phase);
		for (const handle of handles) await handle.dispose().catch(() => undefined);
		await host?.shutdown.shutdown(1).catch(() => undefined);
		process.exitCode = 1;
	}
}

async function fixtureStaging(home: string) {
	// A regular temp copy of only the auditable package inputs; the three
	// imported SDK dependencies point to the same installed immutable copies
	// as the locked bundled backend in this test. No new installation.
	const source = import.meta.dirname;
	const app = join(home, "packaged-app-material");
	const runtime = join(app, "dist", ".lh-private-beta-qa-Ab19Xq", "win-unpacked", "resources", "server", "dsh");
	const scope = join(runtime, "node_modules", "@deepseek-ai");
	const name = "dsh-session-persistence-jsonl";
	const stock = join(source, "node_modules", "@deepseek-ai", name);
	const material = join(scope, name);
	for (const folder of ["lib", "src"]) await mkdir(join(material, folder), { recursive: true });
	await copyFile(resolve(source, "../../package-lock.json"), join(app, "package-lock.json"));
	await copyFile(join(source, "package-lock.json"), join(runtime, "package-lock.json"));
	for (const part of ["package.json", "LICENSE", "lib/index.js", "src/storage.ts"]) {
		await copyFile(join(stock, part), join(material, part));
	}
	for (const dependency of ["dsh-brand", "dsh-llm", "dsh-session-persistence"]) {
		await symlink(await realpath(join(source, "node_modules", "@deepseek-ai", dependency)), join(scope, dependency), "dir");
	}
	const { stageDshJsonlWriter, inspectStagedDshJsonlWriter } = await import("../../scripts/dsh-jsonl-writer-stage.mjs");
	const result = stageDshJsonlWriter(app, runtime);
	assert.deepEqual(inspectStagedDshJsonlWriter(runtime), result);
	assert.deepEqual((await readdir(dirname(result.module))).sort(), ["LICENSE", "tracker.mjs"]);
	assert.deepEqual(await readFile(join(dirname(result.module), "LICENSE")), await readFile(join(stock, "LICENSE")));
	return { module: result.module, runtime, app, material, stageDshJsonlWriter, inspectStagedDshJsonlWriter };
}

if (process.argv[2] === mode) {
	void isolated();
} else {
	test("original DSH sends one fixture lesson and certifies its default-zstd cut through the exact existing writer", {
		skip: process.platform !== "linux", timeout: 70_000,
	}, async t => {
		const { home, env, requests } = await tutorFixture(t, n => {
			const response = plan[n - 1];
			assert.ok(response !== undefined, "there is only one scheduled fixture lesson");
			return response;
		});
		const canonicalHome = await realpath(home);
		const { module: emittedTracker } = await fixtureStaging(canonicalHome);
		const workspace = join(canonicalHome, "workspace");
		await mkdir(workspace, { mode: 0o700 });
		const patch = join(home, "cordis.patch.yml");
		await writeFile(patch, (await readFile(patch, "utf8")).trimEnd() + "\n"
			+ ["session-persistence-jsonl", "session-log-deepseek", "session-telemetry-otel", "llm-deepseek", "llm-deepseek-account",
				"upstream-skills", "agent-instructions", "skill-filesystem", "tool-skill"]
				.map(id => "- id: " + id + "\n  disabled: true\n").join("")
			+ "- id: web-runtime\n  config:\n    openBrowser: false\n    printUrl: false\n"
			+ "- insert:\n    - id: isolated-native-markdown-writer-witness\n      name: " + JSON.stringify(pathToFileURL(import.meta.filename).href)
			+ "\n      config:\n        root: " + JSON.stringify(join(home, "writer-cut-sessions")) + "\n");
		try {
			const { stdout } = await promisify(execFile)(process.execPath, [import.meta.filename, mode, emittedTracker], {
				cwd: workspace, env: { ...env, LH_DSH_DEBUG: undefined, NODE_DISABLE_COMPILE_CACHE: "1" },
				timeout: 62_000, signal: t.signal,
			});
			assert.ok(stdout.split("\n").includes("writer-cut=verified"));
		} catch (error) {
			const stderr = (error as { stderr?: string }).stderr ?? "";
			const phase = /writer-cut=blocked:([a-z-]+)/u.exec(stderr)?.[1];
			assert.fail("Cold writer fixture stopped at " + (phase ?? "isolated-child"));
		}
		assert.equal(requests.length, plan.length, "one fresh turn, only the three scheduled local calls");
		assert.ok(requests.every(request => request.model === selection.model &&
			request.tools.map(tool => tool.function.name).sort().join(",") === "present,write"));
	});

	test("build-only writer leaf rejects changed material, links and any pre-existing stage", { skip: process.platform !== "linux" }, async t => {
		const { home, requests } = await tutorFixture(t, () => undefined);
		const { module, runtime, app, material, stageDshJsonlWriter, inspectStagedDshJsonlWriter } =
			await fixtureStaging(await realpath(home));
		const fixed = /The locked private DSH writer material could not be verified\./u;
		const expected = await readFile(module);
		assert.throws(() => stageDshJsonlWriter(app, runtime), fixed);
		assert.deepEqual(await readFile(module), expected, "a previous output never gets replaced");
		await writeFile(module, Buffer.from("export const harmless = false;\n"));
		assert.throws(() => inspectStagedDshJsonlWriter(runtime), fixed);
		await writeFile(module, expected);
		const installed = join(material, "src", "storage.ts");
		const source = await readFile(installed);
		await writeFile(installed, Buffer.concat([source, Buffer.from("\n// changed after the lock\n")]));
		assert.throws(() => inspectStagedDshJsonlWriter(runtime), fixed);
		await writeFile(installed, source);
		const withAlias = join(home, "same-staging-alias");
		await symlink(runtime, withAlias, "dir");
		assert.throws(() => inspectStagedDshJsonlWriter(withAlias), fixed);

		// Ordinary verified package bytes at the shared build input do not
		// grant authority to generate a writer there.
		await rm(dirname(module), { recursive: true });
		const shared = join(app, ".next", "dsh");
		await mkdir(dirname(shared));
		await rename(runtime, shared);
		assert.throws(() => stageDshJsonlWriter(app, shared), fixed);
		assert.deepEqual((await readdir(shared)).sort(), ["node_modules", "package-lock.json"]);
		assert.equal(requests.length, 0);
	});
}
