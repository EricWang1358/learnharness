import type { AnswerWriter, DraftRpc, SharedValue } from "@/dsh-plugin/src/answer-exchange.jsx";
import type { DraftCard, DraftRow } from "@/dsh-plugin/sync/answer-drafts.mjs";
import { sameAnswer } from "./answer-fields";

type Save = {
	course: string;
	card: DraftCard;
	value: SharedValue;
	link: AnswerWriter;
	running?: Promise<void>;
	failed?: boolean;
};

// Only active while a native editor has left a dirty answer behind. No
// session, message, private notes, DOM or submit callback lives in this map.
export class DepartingAnswers {
	private saves = new Map<string, Save>();
	private listeners = new Set<() => void>();
	private unwatch?: () => void;
	private invalidate?: () => void;
	private checking = false;

	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	};
	read = () => {
		for (const save of this.saves.values()) if (save.failed) return save;
	};

	private changed() {
		// Removing a guard during an Electron close check revokes the entire
		// batch. Let that check answer and retire the idle guard on next use.
		if (!this.saves.size && !this.checking) {
			this.unwatch?.();
			this.unwatch = undefined;
		}
		for (const notify of this.listeners) notify();
	}

	private watch() {
		this.invalidate?.();
		this.unwatch ??= window.lh?.onPrepareClose?.(async invalidate => {
			this.checking = true;
			this.invalidate = invalidate;
			try {
				await Promise.all([...this.saves.values()].map(save => save.running));
				return !this.saves.size;
			} finally { this.checking = false; }
		}, true);
	}

	private run(key: string, save: Save) {
		if (save.running) return save.running;
		save.running = save.link.prepareClose().catch(() => false).then(ok => {
			if (this.saves.get(key) !== save) return; // Reopened, possibly left again.
			save.running = undefined;
			if (ok) {
				this.saves.delete(key);
				save.link.stop();
			} else save.failed = true;
			this.changed();
		});
		return save.running;
	}

	retry = () => {
		const failed = this.read();
		for (const [key, save] of this.saves) if (save === failed) return this.run(key, save);
	};

	// The original can disappear after navigation. A learner who explicitly
	// retained a copy can dismiss this guard. Never clear either stored draft.
	savedElsewhere(save: Save) {
		if (save !== this.read() || save.running) return;
		for (const [key, current] of this.saves) if (save === current) {
			this.saves.delete(key);
			save.link.stop();
			this.changed();
			return;
		}
	}

	bind(course: string, space: string, native: string, card: DraftCard, rpc: DraftRpc) {
		const key = JSON.stringify([course, space, native, card]);
		const parked = this.saves.get(key);
		let edit = parked?.value;
		const accepts = ({ channel, card: other }: DraftRow) => channel === "desktop" &&
			card.stem === other.stem && card.context === other.context && card.multi === other.multi &&
			card.confidence === other.confidence && card.canSkip === other.canSkip &&
			card.options.length === other.options.length && card.options.every((option, i) => option === other.options[i]);
		return {
			accepts, card,
			resume: parked?.link,
			get edit() { return edit; },
			changed(value?: SharedValue) { edit = value; },
			synced(value: SharedValue) { if (sameAnswer(value, edit)) edit = undefined; },
			enter: (link: AnswerWriter) => {
				if (this.saves.get(key)?.link !== link) return;
				this.saves.delete(key);
				this.changed();
			},
			leave: (link: AnswerWriter) => {
				if (!edit || !link.park(edit, rpc, accepts)) return false;
				const save = { course, value: edit, card, link };
				this.saves.set(key, save);
				this.watch();
				void this.run(key, save);
				return true;
			},
		};
	}
}
