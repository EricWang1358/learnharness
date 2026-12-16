import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Agent, AgentHandle } from "@deepseek-ai/dsh-agent";
import { loadLayeredEnv } from "@deepseek-ai/dsh-app-boot";
import type { Context } from "@deepseek-ai/cordis";
import { runProfile } from "@deepseek-ai/dsh/profile-boot";
import { FsError, type FsTarget, type FsWriteIntent, type FsWriteOutcome } from "@deepseek-ai/dsh-fs";
import { SandboxedFileSystem } from "@deepseek-ai/dsh-fs-sandbox";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { SessionId, type SessionEvent } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-tool-present/types";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { tutorFixture } from "../../tests/dsh/upstream.ts";
import { protectedCourseTools, type PrivateCourseTools } from "./private-course-tools.ts";

// Test only. A private profile mounts this file as an explicit Cordis provider
// in its own cold child. The deployed provider, worker and manifests are untouched.
const childMode = "--native-publication-contract-child";
const basename = "course-note.md";
const body = "# Synthetic lesson\n\nA → B.\n";
const course = ["chat_a_1234abcd", "chat_b_abcd1234", "chat_c_1234abcd", "chat_d_abcd1234"] as const;
const model = { provider: "classroom", model: "tutor" };
const write = (content = body) => ({ name: "write", id: "worksheet-shared-provider-id", input: { file_path: basename, content } });
const present = { name: "present", id: "worksheet-present", input: { files: [{ path: basename }] } };
const replies = ["Presented the note.", "The existing note was not replaced.", "No note here.", "No active publication now.", "No receipt for incomplete cleanup."];
const plan = [write(), present, replies[0], write("A later draft."), replies[1],
	write(), replies[2], write(), replies[3], write(), present, replies[4]] as const;
const allowed = ["present", "write"];
const refusal = () => new FsError("Private synthetic publication not admitted", "FS_SANDBOX_DENIED");
const sameId = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;

type Grant = {
	agent: Agent; input: string; turn?: number; cwd: string; live: boolean; used: boolean;
	fault?: "lose-owner" | "cleanup"; accepted?: ToolExecution["token"];
};

type Dispatch = {
	grant: Grant; exec: ToolExecution; intent?: "createIfAbsent"; observation: boolean; file?: string;
};

/**
 * Uses the unchanged official filesystem service/loader registration mechanism.
 * This bounded Linux fake substitutes only the final publication provider call;
 * no part of this fixture claims Windows handles, ACLs, or inherited sandbox
 * checks inside the overridden method. All other mutations are denied.
 */
export default class FixtureCourseFileSystem extends SandboxedFileSystem {
	private readonly execution = new AsyncLocalStorage<Dispatch>();
	private readonly observations = new Map<ToolExecution["token"], Dispatch>();
	private live?: Grant;
	private appContext?: Context;
	readonly stages: string[] = [];
	stockStageAttempts = 0;
	readonly filesAccepted = new Set<Grant>();
	readonly faults = { lost: 0, cleanup: 0, existing: 0, unowned: 0 };

	override internals = { tempDirName: () => { this.stockStageAttempts++; throw refusal(); } };

	bindWitnesses(ctx: Context) {
		// Explicitly bind the owning application context once after boot. The
		// provider's own Cordis injection is sandboxPolicy only; asking it for
		// workingDirectory would create a provider/consumer dependency cycle.
		if (this.appContext) throw refusal();
		this.appContext = ctx;
		ctx.on("tools/execute", (exec, next) => {
			const grant = this.live;
			if (exec.name !== "write" || !grant || !this.active(grant, exec)) return next();
			return this.execution.run({ grant, exec, observation: false }, next);
		});
		ctx.on("fs/write-intent", async (target, actor, next) => {
			const intent = await next(); // preserve the actual protected application's decision
			const current = this.execution.getStore();
			if (current && actor && "token" in actor && actor.token === current.exec.token &&
				this.processPath(target) === join(current.grant.cwd, basename) && intent?.kind === "createIfAbsent") {
				current.intent = intent.kind;
				this.stages.push("intent");
			}
			return intent;
		}, { prepend: true });
		ctx.on("fs/observed", (target, outcome, actor) => {
			const current = this.execution.getStore();
			if (current && actor && "token" in actor && actor.token === current.exec.token &&
				current.file === this.processPath(target) && outcome.kind === "present") {
				// The opaque provider version is deliberately not a held-file id.
				current.observation = true;
				this.observations.set(current.exec.token, current);
				this.stages.push("observed");
			}
		});
		ctx.on("tools/result", (exec, result) => {
			const witness = this.observations.get(exec.token);
			this.observations.delete(exec.token);
			if (!witness || !this.active(witness.grant, exec) || !witness.observation || result.isError) return undefined;
			const meta = result.meta as { operation?: unknown; path?: unknown; version?: unknown } | undefined;
			if (meta?.operation === "create" && meta.path === witness.file && meta.version === undefined) {
				witness.grant.accepted = exec.token;
				this.filesAccepted.add(witness.grant);
				this.stages.push("result");
			}
			return undefined;
		});
	}

	arm(grant: Grant) {
		if (this.live) throw refusal();
		this.live = grant;
	}

	release(grant: Grant) {
		grant.live = false;
		if (this.live === grant) this.live = undefined;
	}

	private active(grant: Grant, exec: ToolExecution) {
		const ctx = this.appContext;
		return ctx !== undefined && this.live === grant && grant.live && grant.turn !== undefined &&
			exec.agent === grant.agent && exec.toolStep?.agent === grant.agent && !exec.host && !exec.parent &&
			exec.name === "write" && exec.definition === ctx.tools.get("write", grant.agent) &&
			ctx.agents.get(grant.agent.id) === grant.agent &&
			ctx.workingDirectory.get(grant.agent.session) === grant.cwd &&
			grant.agent.session.header.cwd === grant.cwd && !exec.signal.aborted &&
			ctx.agents.turnBoundaryOf(grant.agent.session).lastTurn === grant.turn &&
			ctx.agents.turnBoundaryOf(grant.agent.session).openTurnStartSeq !== null;
	}

	override async writeText(target: FsTarget, content: string, expected?: FsWriteIntent,
		signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsWriteOutcome> {
		const current = this.execution.getStore();
		if (!current || !this.active(current.grant, current.exec)) {
			this.faults.unowned++;
			throw refusal();
		}
		const { grant } = current;
		const file = join(grant.cwd, basename);
		if (grant.used || !signal || current.intent !== "createIfAbsent" || expected?.kind !== "createIfAbsent" ||
			policy?.mode !== "workspace-write" || policy.workspaceRoot !== grant.cwd || policy.sessionId !== grant.agent.id ||
			policy.additionalWritableRoots?.length || this.processPath(target) !== file || target.displayPath !== file ||
			(Buffer.byteLength(content, "utf8") > 256)) throw refusal();
		grant.used = true; // consume before the first accepted mutation
		this.stages.push("provider");
		const stillOwned = () => {
			signal.throwIfAborted();
			if (!this.active(grant, current.exec)) throw refusal();
		};
		// Existing, isolated fixture directory only. This test has no path
		// writer fallback and intentionally does not call super.writeText().
		const stage = join(grant.cwd, ".synthetic-contract-stage");
		const root = await open(grant.cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		let staged: Awaited<ReturnType<typeof open>> | undefined;
		let created = false;
		let keepFailedStage = false;
		try {
			const rootInfo = await root.stat({ bigint: true });
			if (!rootInfo.isDirectory() || !sameId(rootInfo, await lstat(grant.cwd, { bigint: true })) ||
				await realpath(grant.cwd) !== grant.cwd) throw refusal();
			stillOwned();
			staged = await open(stage, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			created = true;
			await staged.writeFile(content, "utf8");
			await staged.sync();
			const stageInfo = await staged.stat({ bigint: true });
			if (!stageInfo.isFile() || stageInfo.nlink !== 1n || stageInfo.dev !== rootInfo.dev) throw refusal();
			this.stages.push("staged");
			if (grant.fault === "lose-owner") {
				this.faults.lost++;
				this.release(grant);
			}
			stillOwned();
			try { await link(stage, file); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				this.faults.existing++;
				throw new FsError("The file already exists", "FS_NOT_OBSERVED");
			}
			this.stages.push("linked");
			if (grant.fault === "cleanup") {
				keepFailedStage = true;
				this.faults.cleanup++;
				throw refusal(); // a committed but incomplete publication is not a receipt
			}
			await unlink(stage);
			created = false;
			this.stages.push("cleaned");
			stillOwned();
			const actual = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				const leaf = await actual.stat({ bigint: true });
				const bytes = Buffer.from(content, "utf8");
				if (!leaf.isFile() || !sameId(leaf, stageInfo) || leaf.nlink !== 1n || leaf.size !== BigInt(bytes.length) ||
					!(await actual.readFile()).equals(bytes)) throw refusal();
			} finally { await actual.close(); }
			const info = await this.stat(target, signal);
			stillOwned();
			if (info?.type !== "file") throw refusal();
			current.file = file;
			this.stages.push("completed-provider");
			return { operation: "create", version: info.version, before: null, after: content };
		} finally {
			await staged?.close();
			try { if (created && !keepFailedStage) await unlink(stage); }
			finally { await root.close(); }
		}
	}

	override async writeBytes(): Promise<never> { throw refusal(); }
	override async editText(): Promise<never> { throw refusal(); }
	override async patchText(): Promise<never> { throw refusal(); }
	override async deleteFile(): Promise<never> { throw refusal(); }
	override async moveFile(): Promise<never> { throw refusal(); }
}

type Lane = { handle: AgentHandle; scope: PrivateCourseTools; cwd: string; events: SessionEvent[] };

async function isolated() {
	let stage = "profile";
	let host: Awaited<ReturnType<typeof runProfile>> | undefined;
	const handles: AgentHandle[] = [];
	try {
		host = await runProfile({ environment: loadLayeredEnv("dsh"), profile: "web",
			args: ["--host", "127.0.0.1", "--port", "0", "--no-open"], patchFiles: [] });
		stage = "selected-provider";
		const { ctx } = host;
		const mounted = ctx.fs;
		assert.ok(mounted instanceof FixtureCourseFileSystem && mounted.sandboxMode === "workspace-write");
		const fs: FixtureCourseFileSystem = mounted;
		assert.equal(fs.stockStageAttempts, 0);
		const workspace = await realpath(process.cwd());
		const owned = protectedCourseTools(ctx, workspace);
		fs.bindWitnesses(ctx);
		const preset = (await ctx.agentPresets.resolve()).id;
		const options = await ctx.llm.resolveCallConfig(model);
		async function lane(id: string): Promise<Lane> {
			const scope = await owned.prepare(id, false);
			const events: SessionEvent[] = [];
			const handle = await ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: scope.path, agentPreset: preset },
				agentOptions: options, setup: async (agentCtx, agent) => {
					await ctx.agentPresets.mount(agentCtx, preset);
					scope.configure(agentCtx, []);
					scope.bind(agentCtx, agent, []);
					owned.bind(agent, scope);
					agentCtx.on("session/event", (session, event) => {
						if (session === agent.session) events.push(event);
					});
				} });
			handles.push(handle);
			handle.agent.model.select(model);
			assert.deepEqual(ctx.tools.getAll(handle.agent).map(tool => tool.name).sort(), allowed);
			return { handle, events, scope, cwd: scope.path };
		}
		async function drive(lane: Lane, label: string, armed = true, fault?: Grant["fault"]) {
			const agent = lane.handle.agent;
			const message = createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: label }] });
			const grant: Grant = { agent, input: message.id, cwd: lane.cwd, live: true, used: false, fault };
			const unlinkClaim = agent.ctx.on("agent/inbox/claimed", input => {
				if (input.agent !== agent || input.message.id !== grant.input) return;
				lane.scope.claim(message.id, input.turn);
				grant.turn = input.turn;
			});
			lane.scope.begin(message.id, true);
			if (armed) fs.arm(grant);
			try {
				agent.followup(message);
				await agent.whenIdle();
				await ctx.sessions.flush(agent.session);
				assert.ok(grant.turn !== undefined && lane.events.some(event => event.type === "turn/end" &&
					event.data.turn === grant.turn && event.data.reason.kind === "completed"));
				return grant;
			} finally {
				fs.release(grant);
				lane.scope.end();
				await unlinkClaim();
			}
		}

		stage = "owned-write-present";
		const main = await lane(course[0]);
		stage = "owned-sequence";
		const first = await drive(main, "Provide the one synthetic note.");
		stage = "owned-publication-order";
		assert.ok(first.accepted && first.used);
		assert.equal(await readFile(join(main.cwd, basename), "utf8"), body);
		assert.deepEqual(fs.stages, ["intent", "provider", "staged", "linked", "cleaned", "completed-provider", "observed", "result"]);
		stage = "owned-stored-receipt";
		const firstCall = main.events.find(event => event.type === "tool/call" && event.data.name === "write");
		const firstResult = firstCall && main.events.find(event => event.type === "tool/result" && event.sourceEventSeqs?.includes(firstCall.seq));
		const delivered = main.events.find(event => event.type === "deliverables/presented");
		assert.ok(firstCall && firstResult?.type === "tool/result" && !firstResult.data.message.isError && delivered && firstResult.seq < delivered.seq);
		assert.equal(main.events.filter(event => event.type === "deliverables/presented").length, 1);

		stage = "one-shot-collision";
		const repeated = await drive(main, "Do not replace the existing note.");
		assert.ok(repeated.used && !repeated.accepted);
		assert.equal(await readFile(join(main.cwd, basename), "utf8"), body);
		assert.deepEqual(await readdir(main.cwd), [basename]);
		assert.equal(fs.faults.existing, 1);

		stage = "other-course";
		const peer = await lane(course[1]);
		const outside = await drive(peer, "No publication lease for this course.", false);
		assert.ok(!outside.used && !outside.accepted);
		assert.deepEqual(await readdir(peer.cwd), []);
		assert.equal(fs.faults.unowned, 1);

		stage = "lost-owner";
		const revoked = await lane(course[2]);
		const expired = await drive(revoked, "Withdraw the synthetic owner before publication.", true, "lose-owner");
		assert.ok(expired.used && !expired.accepted && fs.faults.lost === 1);
		assert.deepEqual(await readdir(revoked.cwd), []);

		stage = "cleanup-failure";
		const dirty = await lane(course[3]);
		const incomplete = await drive(dirty, "Do not publish a receipt if staging cleanup fails.", true, "cleanup");
		assert.ok(incomplete.used && !incomplete.accepted && fs.faults.cleanup === 1);
		const unfinished = await lstat(join(dirty.cwd, basename), { bigint: true });
		assert.equal(unfinished.nlink, 2n, "fixture cleanup failure cannot stand in for a completed note");
		assert.ok(!dirty.events.some(event => event.type === "deliverables/presented"));
		assert.ok(!dirty.events.some(event => event.type === "tool/result" && !event.data.message.isError));

		stage = "quiescence";
		assert.equal(fs.stockStageAttempts, 0);
		assert.deepEqual([...fs.filesAccepted], [first]);
		for (const handle of handles.splice(0)) await handle.dispose();
		await host.shutdown.shutdown(0);
		console.log("native-publication-contract=verified");
	} catch {
		console.error("native-publication-contract=blocked:" + stage);
		for (const handle of handles.splice(0)) await handle.dispose();
		await host?.shutdown.shutdown(1);
		process.exitCode = 1;
	}
}

if (process.argv[2] === childMode) {
	// The profile loader imports this same evaluated module as its provider.
	void isolated();
} else {
	test("the locked stock tools use a separately registered early per-owner provider, never stock staging", {
		skip: process.platform !== "linux", timeout: 75_000,
	}, async t => {
		const { home, env, requests } = await tutorFixture(t, n => {
			const reply = plan[n - 1];
			assert.ok(reply !== undefined, "only the scheduled synthetic requests are admitted");
			return reply;
		});
		const workspace = join(await realpath(home), "owned-workspaces");
		const sessions = join(home, "sessions");
		await mkdir(workspace, { mode: 0o700 });
		const patch = join(home, "cordis.patch.yml");
		await writeFile(patch, (await readFile(patch, "utf8")).trimEnd()
			+ "\n- id: session-persistence-jsonl\n  config:\n    root: " + JSON.stringify(sessions) + "\n    compression: none\n"
			+ ["session-log-deepseek", "session-telemetry-otel", "llm-deepseek", "llm-deepseek-account", "upstream-skills"]
				.map(id => "- id: " + id + "\n  disabled: true\n").join("")
			+ "- id: web-runtime\n  config:\n    openBrowser: false\n    printUrl: false\n"
			+ "- id: fs-sandbox\n  disabled: true\n"
			+ "- insert:\n    - id: synthetic-note-provider\n      name: " + JSON.stringify(pathToFileURL(import.meta.filename).href)
			+ "\n      config:\n        cwd: " + JSON.stringify(workspace) + "\n");
		try {
			const { stdout } = await promisify(execFile)(process.execPath, [import.meta.filename, childMode], {
				cwd: workspace, env: { ...env, LH_DSH_DEBUG: undefined }, timeout: 61_000, signal: t.signal,
			});
			assert.ok(stdout.split("\n").includes("native-publication-contract=verified"));
		} catch (error) {
			const stderr = (error as { stderr?: string }).stderr ?? "";
			const phase = /native-publication-contract=blocked:([a-z-]+)/u.exec(stderr)?.[1];
			assert.fail("Cold provider fixture stopped at " + (phase ?? "isolated-child"));
		}
		assert.equal(requests.length, plan.length);
		assert.ok(requests.every(request => request.tools.map(tool => tool.function.name).sort().join(",") === allowed.join(",")));
		const journalCounts = [];
		for (const id of course) {
			const matches = [];
			for (const bucket of await readdir(sessions, { withFileTypes: true })) {
				if (!bucket.isDirectory()) continue;
				const dir = join(sessions, bucket.name, id);
				const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return [];
					throw error;
				});
				for (const name of names) if (/^session(?:\.v[1-9][0-9]*)?\.jsonl$/u.test(name)) matches.push(join(dir, name));
			}
			assert.equal(matches.length, 1);
			const [header, ...events] = (await readFile(matches[0]!, "utf8")).trimEnd().split("\n")
				.map(line => JSON.parse(line) as { type: string; id?: string; cwd?: string; data?: { meta?: { operation?: string } } });
			assert.ok(header?.type === "session" && header.id === id && header.cwd === join(workspace, id));
			journalCounts.push([
				events.filter(event => event.type === "tool/result" && event.data?.meta?.operation === "create").length,
				events.filter(event => event.type === "deliverables/presented").length,
			]);
		}
		assert.deepEqual(journalCounts, [[1, 1], [0, 0], [0, 0], [0, 0]]);
	});
}
