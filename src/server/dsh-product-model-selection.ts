import { productDshModelSelection } from "../core/dsh-product-model.ts";

type Choice = Readonly<NonNullable<ReturnType<typeof productDshModelSelection>>>;

/**
 * The owner is the opaque live settings authority, never a renderer field.
 * The Windows worker verifies it inside the native DSH editor transaction.
 */
export function createOwnedDshModelSelection<Owner extends object>(ports: {
	currentOwner(): Owner | undefined;
	/** Only choices known to the exact owner; no provider discovery or auth. */
	permits(owner: Owner, choice: Choice): boolean | Promise<boolean>;
	/** The adapter must bind the write to this profile, recheck stillOwned
	 * at its own commit boundary, and use DSH's native default editor. */
	saveNativeDefault(owner: Owner, choice: Choice, stillOwned: () => boolean): Promise<void>;
	/** Read the current explicitly persisted native choice, not the request. */
	readNativeDefault(owner: Owner): unknown | Promise<unknown>;
}) {
	let pending = false;
	const unavailable = () => new Error("DSH model selection unavailable");

	return async (request: unknown, signal?: AbortSignal): Promise<Choice> => {
		const candidate = productDshModelSelection(request);
		if (!candidate || pending || signal?.aborted) throw unavailable();
		const choice = Object.freeze(candidate);
		pending = true;
		try {
			const owner = ports.currentOwner();
			if (!owner) throw unavailable();
			const stillOwned = () => !signal?.aborted && ports.currentOwner() === owner;
			if (await ports.permits(owner, choice) !== true || !stillOwned()) throw unavailable();

			await ports.saveNativeDefault(owner, choice, stillOwned);
			if (!stillOwned()) throw unavailable();

			const observed = productDshModelSelection(await ports.readNativeDefault(owner));
			if (!stillOwned() || !observed || observed.provider !== choice.provider ||
				observed.model !== choice.model || observed.effort !== choice.effort) throw unavailable();
			return Object.freeze(observed);
		} catch {
			// If a save has already become durable, later owner loss still
			// suppresses success. Do not attempt rollback under another owner.
			throw unavailable();
		} finally { pending = false; }
	};
}
