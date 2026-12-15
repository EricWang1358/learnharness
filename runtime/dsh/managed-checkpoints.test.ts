import assert from "node:assert/strict";
import test from "node:test";
import { ManagedCheckpoints } from "./managed-checkpoints.ts";

test("H54g: stale and duplicate receipts cannot acknowledge the next checkpoint", async () => {
	const checkpoints = new ManagedCheckpoints();
	const controller = new AbortController();
	const first = checkpoints.open(7, controller.signal);
	let firstConfirmed = false;
	const observingFirst = first.confirmed.then(() => { firstConfirmed = true; });

	checkpoints.acknowledge(7, first.token + 100);
	checkpoints.acknowledge(8, first.token);
	await Promise.resolve();
	assert.equal(firstConfirmed, false, "only the matching run and token confirm an event");

	checkpoints.acknowledge(7, first.token);
	await observingFirst;
	assert.equal(firstConfirmed, true);
	checkpoints.acknowledge(7, first.token);
	first.dispose();

	const second = checkpoints.open(7, controller.signal);
	let secondConfirmed = false;
	const observingSecond = second.confirmed.then(() => { secondConfirmed = true; });
	checkpoints.acknowledge(7, first.token);
	await Promise.resolve();
	assert.equal(secondConfirmed, false, "a delayed receipt must not confirm a later event");

	checkpoints.acknowledge(7, second.token);
	await observingSecond;
	second.dispose();
});

test("H54g: cancellation or disconnect releases a checkpoint without accepting late receipts", async () => {
	const checkpoints = new ManagedCheckpoints();
	const controller = new AbortController();
	const pending = checkpoints.open(3, controller.signal);
	let confirmed = false;
	const observing = pending.confirmed.then(() => { confirmed = true; }, () => undefined);
	const rejected = assert.rejects(pending.confirmed, error =>
		error instanceof Error && error.message === "Classroom disconnected");
	controller.abort(new Error("Classroom disconnected"));
	await rejected;
	await observing;
	pending.dispose();
	checkpoints.acknowledge(3, pending.token);
	assert.equal(confirmed, false);
	assert.throws(
		() => checkpoints.open(3, controller.signal),
		/Classroom disconnected/,
	);
});
