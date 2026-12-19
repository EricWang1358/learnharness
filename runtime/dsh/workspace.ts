import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-working-directory";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-api-settings-controller";
import type { PresetOption } from "@deepseek-ai/dsh-permission-presets";
import type { ApprovalOutcome } from "@deepseek-ai/dsh-user-approval";
import type {} from "@deepseek-ai/dsh-jobs";
import type {} from "@deepseek-ai/dsh-subagent";
import type { DshPermissionCatalog, DshWorkspace, DshWorkspaceEvent } from "../../src/core/contracts/dsh-classroom.ts";

export function subagentLimits(ctx: Context) {
	const service = ctx.get("subagents");
	if (!service) return;
	const maxDepth = service.resolveMaxDepth();
	if (maxDepth === undefined) return;
	return { maxDepth, maxActiveSubagents: service.maxActiveSubagents };
}

export function permissionCatalog(ctx: Context): DshPermissionCatalog {
	const catalog = ctx.permissionPresets.catalog();
	const option = (p: PresetOption) => {
		const { sandbox, approval } = ctx.permissionPresets.resolve(p.value);
		return { ...p, sandbox, approval };
	};
	return { subagent: subagentLimits(ctx), options: catalog.options.map(option), defaultOptions: catalog.defaultOptions.map(option), defaultPreset: catalog.defaultPreset };
}

export async function updateDefaultPermission(ctx: Context, value: string) {
	if (!ctx.permissionPresets.catalog().defaultOptions.some(o => o.value === value)) return false;
	const ns = ctx.settingsController.describe().namespaces.find(s => s.ns === "permission");
	if (!ns) return false;
	await ctx.settingsController.mutate(ns.ns, [{ op: "set", path: ["defaultPreset"], value }], ns.revision);
	return ctx.permissionPresets.defaultPreset === value;
}

type Publish = (event: DshWorkspaceEvent) => void;
type Pending = { sessionId: string; settle: (outcome: ApprovalOutcome) => void };

/** The DSH approval service owns the operation, policy and audit trail. We
 * supply one answerer for scoped classroom Agents, never a standing grant. */
export class WorkspaceBridge {
	publish: Publish;
	pending = new Map<string, Pending>();
	private readonly catalogChanged?: () => void;
	constructor(publish: Publish, catalogChanged?: () => void) {
		this.publish = publish;
		this.catalogChanged = catalogChanged;
	}

	/** The embedded DSH client and classroom watch the same DSH profile.
	 * Refresh only after the classroom worker has actually applied a change.
	 * Credential names and config values stay inside DSH. */
	observeCatalog(ctx: Context) {
		if (!this.catalogChanged) return;
		let pending: ReturnType<typeof setTimeout> | undefined;
		const refresh = () => {
			clearTimeout(pending);
			pending = setTimeout(() => this.catalogChanged?.(), 120);
			pending.unref();
		};
		ctx.on("app-boot/config-reload", refresh);
		ctx.on("credentials/reference-updated", refresh);
		ctx.effect(() => () => clearTimeout(pending));
	}

	answer(sessionId: string, requestId: string, allow: boolean) {
		const pending = this.pending.get(requestId);
		if (!pending || pending.sessionId !== sessionId || typeof allow !== "boolean") return false;
		pending.settle(allow ? "allowed-once" : "rejected");
		return true;
	}

	cancel(sessionId?: string) {
		for (const pending of this.pending.values()) {
			if (!sessionId || pending.sessionId === sessionId) pending.settle("cancelled");
		}
	}

	listen(scope: Context, agent: Agent, current: () => boolean, teaching: Set<string>) {
		const sessionId = agent.session.id;
		const calls = new Map<string, { tool: string; summary: string }>();
		scope.on("approval/request", async (req, next) => {
			if (req.agent !== agent) return next();
			if (!current() || req.signal?.aborted) return "cancelled";
			const requestId = randomUUID();
			const { promise, resolve } = Promise.withResolvers<ApprovalOutcome>();
			const settle = (outcome: ApprovalOutcome) => {
				if (!this.pending.delete(requestId)) return;
				resolve(req.signal?.aborted || !current() ? "cancelled" : outcome);
			};
			const cancel = () => settle("cancelled");
			this.pending.set(requestId, { sessionId, settle });
			req.signal?.addEventListener("abort", cancel, { once: true });
			const description = req.displayReason?.["zh-CN"] ?? req.displayReason?.zh ?? req.reason ?? req.displayReason?.en;
			const summary = req.callId && calls.get(req.callId)?.summary;
			let outcome: ApprovalOutcome = "unavailable";
			try {
				this.publish({ type: "approval", requestId, sessionId, tool: req.toolName, callId: req.callId,
					reason: [description, summary].filter(Boolean).join("\n") || req.toolName });
				outcome = await promise;
				return outcome;
			} finally {
				req.signal?.removeEventListener("abort", cancel);
				this.pending.delete(requestId);
				this.publish({ type: "approval-closed", sessionId, requestId, outcome });
			}
		}, { prepend: true });
		const jobs = new Map<string, { callId: string; tool: string; offset: number; remaining: number }>();
		scope.on("session/event", (session, event) => {
			if (session !== agent.session) return;
			if (event.type === "tool/call" && !teaching.has(event.data.name)) {
				const { callId, name: tool } = event.data;
				const summary = preview(event.data.arguments);
				calls.set(callId, { tool, summary });
				this.publish({ type: "tool", sessionId, callId, tool, phase: "start", text: summary });
			}
			if (event.type === "tool/result") {
				const { toolCallId: callId, content, isError } = event.data.message;
				const call = calls.get(callId);
				if (!call) return;
				calls.delete(callId);
				const result = content.map(c => c.type === "text" ? c.text : "").join("\n");
				this.publish({ type: "tool", sessionId, callId, tool: call.tool, phase: "end", text: excerpt(result), isError });
			}
			if (event.type === "job/registered" && event.data.owner === sessionId) {
				const callId = event.data.toolCall?.rootCallId;
				const call = callId && calls.get(callId);
				if (call && callId) jobs.set(event.data.jobId, { callId, tool: call.tool, offset: 0, remaining: 16384 });
			}
			if (event.type === "job/settled") jobs.delete(event.data.jobId);
			if (event.type === "turn/end") this.cancel(sessionId);
		});
		const registry = scope.get("jobs");
		if (registry) scope.effect(() => registry.events.subscribe({ owner: agent.session.id }, event => {
			if (event.type !== "output") return;
			const job = jobs.get(event.id);
			if (!job || !job.remaining) return;
			const output = registry.readAt(event.id, job.offset, agent.session.id);
			job.offset = output.next;
			const text = output.chunks.map(c => c.text).join("").slice(0, job.remaining);
			job.remaining -= text.length;
			if (text) this.publish({ type: "tool", sessionId, callId: job.callId, tool: job.tool, phase: "update", text });
		}));
		scope.effect(() => () => this.cancel(sessionId));
	}
}

function excerpt(text: string) {
	return text.length > 4096 ? text.slice(0, 4096) + "…" : text;
}

// Never forward whole tool arguments, file bodies, environment maps or
// adapter metadata. Display the requested target alongside the DSH reason.
function preview(raw: string) {
	let args: unknown;
	try { args = JSON.parse(raw); } catch { return ""; }
	if (!args || typeof args !== "object") return "";
	const fields = args as Record<string, unknown>;
	return excerpt(["file_path", "path", "workdir", "pattern", "query", "command", "name"]
		.map(k => fields[k]).filter((s): s is string => typeof s === "string").join("\n"));
}

const unavailable = () => new Error("The selected DSH classroom workspace or permission is unavailable.");

/** Only the application may supply the directory, never a prompt or tool. */
export function prepareWorkspace(ctx: Context, input: DshWorkspace, bridge: WorkspaceBridge) {
	if (!input || !["learn", "create"].includes(input.mode) ||
		(input.role !== undefined && input.role !== "teacher" && input.role !== "assistant") ||
		!ctx.permissionPresets.catalog().options.some(p => p.value === input.permission)) throw unavailable();
	const assistant = input.role === "assistant";
	const generating = assistant && input.mode === "learn";
	const directory = input.cwd;
	if (directory !== undefined && (typeof directory !== "string" || !isAbsolute(directory))) throw unavailable();
	const cwd = directory && normalize(directory);
	const identity = cwd ? (() => {
		try {
			if (realpathSync.native(cwd) === cwd) return statSync(cwd, { bigint: true });
		} catch { /* The local path may no longer exist. */ }
	})() : undefined;
	if (cwd && !identity?.isDirectory()) throw unavailable();
	const create = input.mode === "create";
	const writableTools = create && !!cwd;
	const preset = generating ? "chat" : create ? "cordis" : "standard";
	const instructions = generating
		? "Generate only the requested content. The host owns file merging, presentation and all writes."
		: create
			? assistant ? "Work on the assigned deliverable in this workspace without interrupting the course." :
				"You are in DSH Learn's Creator mode. Follow the user's intent. Handle chat, one-off answers and deliverables directly without requiring a lesson, assessment or plan. During a side task, preserve any suspended question without grading or advancing it."
			: "Teach interactively. You may look up material, load skills and run read-only research commands with the shell when needed (for example a research skill's CLI). Do not change files or run side-effecting commands; delegate requested deliverables and file changes to the assistant.";
	return {
		cwd, preset, instructions: instructions + (!cwd ? " No workspace is selected. Do not use a default folder." : ""),
		async bind(scope: Context, agent: Agent, names: readonly string[]) {
			if (assistant && names.length) throw unavailable();
			const teaching = new Set(names);
			const session = agent.session;
			if (cwd && ctx.workingDirectory.get(session) !== cwd) {
				// A previously unassigned course can acquire its first directory.
				// Existing assignments stay pinned across resumes and forks.
				if (ctx.workingDirectory.get(session) !== realpathSync.native(process.cwd())) throw unavailable();
				await ctx.workingDirectory.set(agent, cwd);
			}
			// Guided research must remain read-only even when the course allows
			// the Creator and background workers to write.
			const permission = create ? input.permission : "read-only";
			ctx.permissionPresets.set(session, permission);
			const current = () => {
				try {
					if (ctx.permissionPresets.current(session) !== permission) return false;
					if (!cwd) return true;
					const policy = ctx.sandboxPolicy.resolve({ session });
					const info = statSync(cwd, { bigint: true });
					return ctx.workingDirectory.get(session) === cwd && !ctx.workingDirectory.host(session) &&
						policy.workspaceRoot === cwd && policy.mode === ctx.permissionPresets.resolve(permission).sandbox &&
						info.dev === identity?.dev && info.ino === identity.ino && realpathSync.native(cwd) === cwd;
				} catch { return false; }
			};
			if (!current()) throw unavailable();
			const readonly = new Set(generating ? [] : [
				...(!assistant ? ["ask_user_question"] : []),
				"web_fetch", "web_search",
				...(cwd ? ["read", "read_image", "glob", "grep", "skill", "list_subagent_models", "pwsh", "bash"] : []),
			]);
			if (!writableTools) {
				// Restrict inherited definitions only. Local teaching tools are
				// registered by the host, including its assistant dispatcher.
				const available = scope.tools.getAll(agent).map(t => t.name);
				const allow = available.filter(name => readonly.has(name));
				// Web tools become visible only after route readiness is known.
				const web = ["web_search", "web_fetch"].filter(name => readonly.has(name) && !allow.includes(name));
				try { scope.tools.restrict({ allow: [...allow, ...web] }); }
				catch { scope.tools.restrict({ allow }); }
			} else if (assistant) scope.tools.restrict({ deny: ["ask_user_question"] });
			scope.tools.guard(exec => {
				if (exec.agent !== agent || exec.signal.aborted || !current()) return "Classroom workspace changed. Reopen this course.";
				if (teaching.has(exec.name)) return;
				if (!create && exec.arguments && typeof exec.arguments === "object" &&
					("sandbox_permissions" in exec.arguments || "run_in_background" in exec.arguments && exec.arguments.run_in_background)) {
					return "Guided research is read-only. Delegate changes and background jobs to the assistant.";
				}
				if ((!writableTools && (!readonly.has(exec.name) || exec.parent || exec.host)) ||
					(assistant && exec.name === "ask_user_question")) return "Tool unavailable in this classroom mode.";
			});
			bridge.listen(scope, agent, current, teaching);
		},
	};
}
