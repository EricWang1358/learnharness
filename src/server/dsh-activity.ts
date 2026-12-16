import { emit } from "../core/events.ts";
import type { DshWorkspaceEvent } from "../core/contracts/dsh-classroom.ts";
import type { WorkspaceApproval, WorkspaceTrace } from "../core/dsh-workspace.ts";

const shared = globalThis as typeof globalThis & { __lhWorkspaceActivity?: {
	approvals: Map<string, WorkspaceApproval>;
	traces: Map<string, WorkspaceTrace[]>;
	pending?: ReturnType<typeof setTimeout>;
} };
export const activity = shared.__lhWorkspaceActivity ??= {
	approvals: new Map<string, WorkspaceApproval>(), traces: new Map<string, WorkspaceTrace[]>(),
} as NonNullable<typeof shared.__lhWorkspaceActivity>;

export const changed = () => emit("workspace-changed", {});

export function receiveWorkspaceEvent(event: DshWorkspaceEvent) {
	const { sessionId } = event;
	if (event.type === "approval") {
		activity.approvals.set(event.requestId, { sessionId, requestId: event.requestId, tool: event.tool, reason: event.reason,
			callId: event.callId, ...(sessionId.startsWith("ta-") && { task: sessionId.slice(3) }) });
	} else if (event.type === "approval-closed") {
		activity.approvals.delete(event.requestId);
	} else {
		const { callId, tool, phase, text, isError } = event;
		const history = activity.traces.get(sessionId) ?? [];
		const at = history.findIndex(t => t.callId === callId);
		const current = { callId, tool, phase, text: text.slice(0, 5000), isError, timestamp: Date.now() };
		if (at >= 0) history[at] = current;
		else history.push(current);
		activity.traces.set(sessionId, history.slice(-24));
		while (activity.traces.size > 64) activity.traces.delete(activity.traces.keys().next().value!);
		if (phase === "update") {
			activity.pending ??= setTimeout(() => { activity.pending = undefined; changed(); }, 180);
			return;
		}
	}
	changed();
}

export function clearWorkspaceApprovals() {
	activity.approvals.clear();
	changed();
}
