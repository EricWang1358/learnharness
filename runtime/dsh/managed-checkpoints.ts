export interface ManagedCheckpoint {
	token: number;
	confirmed: Promise<void>;
	dispose(): void;
}

interface ActiveCheckpoint {
	token: number;
	pending: PromiseWithResolvers<void>;
}

/** Match each application receipt to the exact event that requested it. */
export class ManagedCheckpoints {
	#active = new Map<number, ActiveCheckpoint>();
	#nextToken = 0;

	open(id: number, signal: AbortSignal): ManagedCheckpoint {
		signal.throwIfAborted();
		if (this.#active.has(id)) throw new Error("Managed run already has an unacknowledged checkpoint");
		const token = ++this.#nextToken;
		const pending = Promise.withResolvers<void>();
		const abort = () => pending.reject(signal.reason ?? new Error("Managed agent cancelled"));
		signal.addEventListener("abort", abort, { once: true });
		const entry = { token, pending };
		this.#active.set(id, entry);
		return {
			token,
			confirmed: pending.promise,
			dispose: () => {
				signal.removeEventListener("abort", abort);
				if (this.#active.get(id) === entry) this.#active.delete(id);
			},
		};
	}

	acknowledge(id: number, token: number) {
		const active = this.#active.get(id);
		if (active?.token === token) active.pending.resolve();
	}
}
