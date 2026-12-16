import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { FsTarget } from "@deepseek-ai/dsh-fs";
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-working-directory";
import type { NativeLessonFiles, NativeLessonNotes } from "./lesson-writer.ts";

const COURSE = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const NOTE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/u;
const DEVICE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])\.md$/i;
const MAX_BYTES = 32 * 1024;
const TEACHING = new Set(["probe", "recall", "probe_done", "quiz", "explain", "plan_init"]);
const blocked = "This tool is not available in the owned classroom turn.";
const unavailable = () => new Error("Private classroom tools are unavailable.");

type ClaimedMessage = { id: string; source: { kind: string } };
type Identity = { dev: bigint; ino: bigint };
type Note = { name: string; token: ToolExecution["token"]; length: number; intentUsed: boolean; committed?: BigIntStats };
type Turn = {
	input: string; saveMarkdown: boolean; canPublish?: () => boolean;
	turn?: number; entered: boolean; write?: Note; presenting: boolean;
};

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
		? value as Record<string, unknown> : undefined;
}

function sameDirectory(path: string, proof?: Identity) {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isDirectory() || realpathSync.native(path) !== path ||
		(proof && (stat.dev !== proof.dev || stat.ino !== proof.ino))) throw unavailable();
	return stat;
}

function posixOwner(stat: BigIntStats, privateLeaf = false) {
	if (process.platform === "win32" || !process.getuid || stat.ino === 0n) return false;
	return stat.uid === BigInt(process.getuid()) && (stat.mode & (privateLeaf ? 0o077n : 0o022n)) === 0n;
}

function utf8Length(value: string) {
	const bytes = Buffer.from(value, "utf8");
	return bytes.toString("utf8") === value ? bytes.length : -1;
}

/** A fixed child chosen by the app's stored course id, never a model path.
 * Windows teaching may carry the private directory as session metadata, but
 * cannot use its file tools on the strength of pathname checks alone.
 */
async function prepareWorkspace(root: string, sessionId: string, resume: boolean) {
	if (!COURSE.test(sessionId) || !isAbsolute(root)) throw unavailable();
	const rootProof = sameDirectory(root);
	const path = join(root, sessionId);
	if (!resume) await mkdir(path, { mode: 0o700 });
	const directoryProof = sameDirectory(path);
	sameDirectory(root, rootProof);
	return {
		path, device: directoryProof.dev,
		verify() {
			try {
				return posixOwner(sameDirectory(root, rootProof)) &&
					posixOwner(sameDirectory(path, directoryProof), true) &&
					directoryProof.dev === rootProof.dev;
			} catch { return false; }
		},
	};
}
type Workspace = { path: string; device?: bigint; verify(): boolean; native?: NativeLessonNotes };

export class PrivateCourseTools {
	readonly path: string;
	readonly canProduceNotes: boolean;
	readonly native?: NativeLessonNotes;
	private agent?: Agent;
	private owners = new Map<string, ToolDefinition>();
	private active?: Turn;
	private readonly ctx: Context;
	private readonly workspace: Workspace;

	constructor(ctx: Context, workspace: Workspace) {
		this.ctx = ctx;
		this.workspace = workspace;
		this.path = workspace.path;
		this.native = workspace.native;
		this.canProduceNotes = workspace.verify() && ctx.fs.sandboxMode === "workspace-write";
	}

	configure(scope: Context, teachingNames: readonly string[]) {
		if (new Set(teachingNames).size !== teachingNames.length || teachingNames.some(name => !TEACHING.has(name))) throw unavailable();
		scope.tools.restrict({ allow: this.canProduceNotes && !this.native ? ["write", "present"] : [] });
	}

	bind(scope: Context, agent: Agent, teachingNames: readonly string[]) {
		if (this.agent || agent.session.header.cwd !== this.path ||
			this.ctx.workingDirectory.get(agent.session) !== this.path) throw unavailable();
		if (this.native && this.canProduceNotes) {
			this.native.install(scope, agent, exec => !!this.turn(exec) && this.notePolicy());
		}
		const names = new Set(this.canProduceNotes ? [...teachingNames, "write", "present"] : teachingNames);
		const advertised = scope.tools.getAll(agent);
		if (advertised.length !== names.size || advertised.some(tool => !names.has(tool.name))) throw unavailable();
		this.agent = agent;
		this.owners = new Map(advertised.map(tool => [tool.name, tool]));
		scope.tools.guard(exec => this.guard(exec));
		scope.on("tools/result", (exec, result) => {
			this.result(exec, result);
			return undefined;
		});
		scope.on("agent/pre-step", ({ agent: owner, turn, messages }, next) => {
			if (owner !== agent || !this.step(turn, messages)) return Promise.resolve({ kind: "reject" as const });
			return next();
		});
	}

	begin(input: string, saveMarkdown = false, canPublish?: () => boolean) {
		if (this.active) throw unavailable();
		this.active = { input, saveMarkdown: saveMarkdown === true, canPublish, entered: false, presenting: false };
	}

	claim(input: string, turn: number) {
		if (this.active?.input === input && this.active.turn === undefined) this.active.turn = turn;
	}

	end(turn?: number) {
		if (turn === undefined || this.active?.turn === turn) this.active = undefined;
	}

	// Revoking a receipt alone is too late: the DSH file tool may not
	// have run yet. Check the same authority before each step and again
	// at the filesystem intent, tool result and presentation boundaries.
	private saveLive(state: Turn) {
		if (!state.saveMarkdown) return false;
		try { return state.canPublish === undefined || state.canPublish() === true; }
		catch { return false; }
	}

	private step(turn: number, messages: readonly ClaimedMessage[]) {
		const state = this.active;
		if (!state || state.turn !== turn || (state.saveMarkdown && !this.saveLive(state))) return false;
		const inputs = messages.filter(m => m.source.kind === "user" || m.source.kind === "learnharness-answer");
		if (state.entered) return inputs.length === 0;
		if (inputs.length !== 1 || inputs[0]?.id !== state.input) return false;
		if (state.saveMarkdown && inputs[0]?.source.kind !== "user") return false;
		state.entered = true;
		return true;
	}

	private turn(exec: Readonly<ToolExecution>) {
		const { agent, active } = this;
		if (!agent || exec.agent !== agent || exec.parent || exec.host || !exec.toolStep || exec.signal.aborted ||
			!active?.entered || active.turn === undefined ||
			exec.definition === undefined || this.owners.get(exec.name) !== exec.definition) return;
		const boundary = this.ctx.agents.turnBoundaryOf(agent.session);
		if (boundary.openTurnStartSeq === null || boundary.lastTurn !== active.turn) return;
		return active;
	}

	private notePath(name: string) { return join(this.path, name); }

	private notePolicy() {
		if (!this.active || !this.saveLive(this.active)) return false;
		const session = this.agent?.session;
		if (!session || !this.canProduceNotes || !this.workspace.verify() ||
			this.ctx.workingDirectory.get(session) !== this.path || session.header.cwd !== this.path ||
			this.ctx.fs.sandboxMode !== "workspace-write") return false;
		const policy = this.ctx.sandboxPolicy.resolve({ session });
		return policy.mode === "workspace-write" && policy.workspaceRoot === this.path && !policy.additionalWritableRoots?.length;
	}

	private leaf(note: Note) {
		try {
			const path = this.notePath(note.name);
			const seen = lstatSync(path, { bigint: true });
			if (seen.isFile() && seen.dev === this.workspace.device && seen.nlink === 1n && seen.size === BigInt(note.length) &&
				posixOwner(seen, true) && realpathSync.native(path) === path) return seen;
		} catch { /* An absent note, changed type or unexpected native target is not a delivery. */ }
	}

	private guard(exec: Readonly<ToolExecution>): string | undefined {
		const state = this.turn(exec);
		if (!state) return blocked;
		if (TEACHING.has(exec.name)) return;
		try {
			if (!this.notePolicy()) return blocked;
			if (this.native) return exec.name === "write" || exec.name === "present" ? undefined : blocked;
			const args = object(exec.arguments);
			if (exec.name === "write") {
				if (state.write || !args || Object.keys(args).length !== 2 || typeof args.file_path !== "string" ||
					!NOTE.test(args.file_path) || DEVICE.test(args.file_path) || typeof args.content !== "string") return blocked;
				const length = utf8Length(args.content);
				if (length < 1 || length > MAX_BYTES) return blocked;
				state.write = { name: args.file_path, length, token: exec.token, intentUsed: false };
				return;
			}
			if (exec.name !== "present" || !args || Object.keys(args).length !== 1 ||
				!Array.isArray(args.files) || args.files.length !== 1 || state.presenting || !state.write?.committed) return blocked;
			const offered = object(args.files[0]);
			if (!offered || Object.keys(offered).some(key => key !== "path" && key !== "description") ||
				offered.path !== state.write.name ||
				(Object.hasOwn(offered, "description") && (typeof offered.description !== "string" ||
					utf8Length(offered.description) < 0 || utf8Length(offered.description) > 256))) return blocked;
			const current = this.leaf(state.write);
			const prior = state.write.committed;
			if (!current || current.dev !== prior.dev || current.ino !== prior.ino ||
				current.mtimeNs !== prior.mtimeNs || current.ctimeNs !== prior.ctimeNs) return blocked;
			state.presenting = true;
		} catch { return blocked; }
	}

	/** The official single-slot create guard; no fallback to unconditional write. */
	authorizeWrite(target: FsTarget, exec: Readonly<ToolExecution>) {
		const note = this.turn(exec)?.write;
		if (this.native || exec.name !== "write" || !note || note.intentUsed || note.token !== exec.token ||
			!this.notePolicy() || this.ctx.fs.processPath(target) !== this.notePath(note.name)) return false;
		note.intentUsed = true;
		return true;
	}

	private result(exec: ToolExecution, result: ToolExecutionResult) {
		const note = this.turn(exec)?.write;
		if (!note || !note.intentUsed || note.token !== exec.token || exec.name !== "write" || result.isError) return;
		try {
			const meta = object(result.meta);
			if (meta?.operation === "create" && meta.path === this.notePath(note.name) && this.notePolicy()) {
				note.committed = this.leaf(note);
			}
		} catch { /* A non-matching result never becomes a write witness. */ }
	}
}

/** Product host only. Its global checks cover agentless/direct calls and
 * native Agents that never went through the app's owned lesson setup. */
export function protectedCourseTools(ctx: Context, root: string, native?: NativeLessonFiles) {
	const agents = new WeakMap<Agent, PrivateCourseTools>();
	ctx.tools.guard(exec => exec.agent && agents.has(exec.agent) ? undefined : blocked);
	ctx.on("working-directory/access", (request, next) => {
		const lane = agents.get(request.agent);
		if (lane && (request.path !== null || ctx.workingDirectory.get(request.agent.session) !== lane.path)) {
			return Promise.reject(unavailable());
		}
		return next();
	});
	ctx.on("fs/write-intent", async (target, actor) => {
		const exec = actor as ToolExecution | undefined;
		const lane = exec?.agent && agents.get(exec.agent);
		try {
			if (lane && exec && lane.authorizeWrite(target, exec)) return { kind: "createIfAbsent" as const };
		} catch { /* Never forward private paths or native errors from the capability boundary. */ }
		throw unavailable();
	});
	return {
		async prepare(sessionId: string, resume: boolean) {
			try {
				if (!native) return new PrivateCourseTools(ctx, await prepareWorkspace(root, sessionId, resume));
				const owned = await native.prepare(sessionId, resume);
				if (!Object.isFrozen(owned) || !COURSE.test(sessionId) || owned.path !== join(root, sessionId) ||
					!owned.isCurrent()) throw unavailable();
				return new PrivateCourseTools(ctx, { path: owned.path, verify: owned.isCurrent, native: owned });
			} catch {
				await native?.stop();
				throw unavailable();
			}
		},
		bind(agent: Agent, lane: PrivateCourseTools) { agents.set(agent, lane); },
		release(agent: Agent, lane: PrivateCourseTools) {
			if (agents.get(agent) === lane) agents.delete(agent);
		},
	};
}
