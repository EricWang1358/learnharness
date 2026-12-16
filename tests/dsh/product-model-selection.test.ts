import assert from "node:assert/strict";
import test from "node:test";
import { createOwnedDshModelSelection } from "../../src/server/dsh-product-model-selection.ts";

const valid = { provider: "fixture", model: "tutor-v2", effort: "medium" };
const refused = { message: "DSH model selection unavailable" };

test("selection contract refuses unknown fields and unlisted choices without touching native settings", async () => {
	const owner = Object.freeze({});
	let touched = 0;
	const choose = createOwnedDshModelSelection({
		currentOwner: () => owner,
		permits: (_, choice) => choice.provider === valid.provider && choice.model === valid.model && choice.effort === valid.effort,
		saveNativeDefault: async () => { touched++; },
		readNativeDefault: () => { touched++; return valid; },
	});
	for (const input of [null, { ...valid, token: "not-a-model-field" }, { ...valid, baseURL: "example.invalid" },
		{ ...valid, model: "unknown" }, { ...valid, provider: "unknown" }, { ...valid, effort: "off" }]) {
		await assert.rejects(choose(input), refused);
	}
	assert.equal(touched, 0);
});

test("one selection transaction owns both mutation and exact persisted readback", async () => {
	const ownerA = Object.freeze({});
	const ownerB = Object.freeze({});
	const validating = Promise.withResolvers<boolean>();
	let owner = ownerA;
	let calls = 0, reads = 0;
	let view = { ...valid, effort: "high" };
	const choose = createOwnedDshModelSelection({
		currentOwner: () => owner,
		permits: () => validating.promise,
		saveNativeDefault: async (held, value, mayCommit) => {
			assert.equal(held, ownerA);
			assert.ok(Object.isFrozen(value));
			assert.ok(mayCommit());
			calls++;
		},
		readNativeDefault: () => { reads++; return view; },
	});

	const old = choose(valid);
	await assert.rejects(choose(valid), refused);
	owner = ownerB; // Revoke before the exact model admits its selection.
	validating.resolve(true);
	await assert.rejects(old, refused);
	assert.deepEqual([calls, reads], [0, 0]);

	owner = ownerA;
	await assert.rejects(choose(valid), refused); // wrong readback effort
	assert.deepEqual([calls, reads], [1, 1]);
	view = { ...valid };
	assert.deepEqual(await choose(valid), valid);
	assert.deepEqual([calls, reads], [2, 2]);
});

test("a lost commit lease does not publish success or retry under a different owner", async () => {
	const owner = Object.freeze({});
	const controller = new AbortController();
	const committing = Promise.withResolvers<void>();
	const releaseCommit = Promise.withResolvers<void>();
	let read = 0, writes = 0;
	const choose = createOwnedDshModelSelection({
		currentOwner: () => owner,
		permits: () => true,
		async saveNativeDefault(_, __, mayCommit) {
			committing.resolve();
			await releaseCommit.promise;
			if (!mayCommit()) throw new Error("diagnostic not exposed");
			writes++;
		},
		readNativeDefault: () => { read++; return valid; },
	});
	const pending = choose(valid, controller.signal);
	await committing.promise;
	controller.abort();
	releaseCommit.resolve();
	await assert.rejects(pending, refused);
	assert.deepEqual([read, writes], [0, 0]);

	const vanished = createOwnedDshModelSelection({
		currentOwner: () => owner,
		permits: () => true,
		saveNativeDefault: async () => {},
		readNativeDefault: () => { throw new Error("detail not for the classroom"); },
	});
	await assert.rejects(vanished(valid), refused);
});

test("losing the owner after a durable save revokes only publication, never writes back under a successor", async () => {
	const old = Object.freeze({});
	const next = Object.freeze({});
	let lease = old, writes = 0, reads = 0;
	const choose = createOwnedDshModelSelection({
		currentOwner: () => lease,
		permits: () => true,
		saveNativeDefault: async (selected, _, mayCommit) => {
			assert.equal(selected, old);
			assert.equal(mayCommit(), true);
			writes++;
		},
		readNativeDefault: () => { reads++; lease = next; return valid; },
	});
	await assert.rejects(choose(valid), refused);
	assert.deepEqual([writes, reads], [1, 1]);
});
