import type { DshActivity, StreamUpdate } from "../core/contracts/dsh-classroom.ts";

type Part = { type: "text"; text: string } | { type: "thinking"; thinking: string };

/** SSE consumers replace a whole draft on every update, including after
 * reattachment. DSH indexes belong to one attempt and may be interleaved.
 * Keep successful steps through tools and drop only a failed retry's draft. */
export class DshLiveReply {
	private completed: Part[] = [];
	private current = new Map<number, Part>();
	private attempt?: string;
	private activity?: DshActivity;
	private ends: number[] = [];

	snapshot(content = [...this.completed, ...this.current.values()]) {
		return { content, ends: [...this.ends], activity: this.activity };
	}

	apply(event: Exclude<StreamUpdate, { type: "retry" }>): Part[] | undefined {
		if (event.type === "start") {
			this.current.clear();
			this.attempt = event.attempt;
			this.activity = this.completed.length ? "working" : undefined;
		} else if (this.attempt !== event.attempt) {
			return;
		} else if (event.type === "activity") {
			if (this.activity === event.activity) return;
			this.activity = event.activity;
		} else if (event.type === "end") {
			// Keep an announced question visible through validation and saving.
			// A failed attempt must not leave its tool state on the next one.
			if (!event.committed) this.activity = undefined;
			if (event.committed && this.current.size) {
				this.completed.push(...this.current.values());
				this.ends.push(this.completed.length);
			}
			this.current.clear();
			this.attempt = undefined;
		} else {
			const index = event.index ?? 0;
			const kind = event.type === "block" ? event.kind : event.type;
			const part = this.current.get(index);
			if (!event.text) return;
			if (part && (part.type === "text") !== (kind === "text")) return;
			const previous = part?.type === "text" ? part.text : part?.thinking ?? "";
			const text = event.type === "block" ? event.text : previous + event.text;
			if (previous === text) return;
			this.activity = undefined;
			this.current.set(index, kind === "text" ? { type: "text", text } : { type: "thinking", thinking: text });
		}
		// Do not manufacture a blank text block. An empty assistant snapshot
		// projects the existing Thinking row until real content is available.
		return [...this.completed, ...this.current.values()];
	}
}
