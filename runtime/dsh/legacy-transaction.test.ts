import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { tutorFixture } from "../../tests/dsh/upstream.ts";

test("a private legacy reservation permits only the app's first turn until it persists the receipt", { timeout: 60_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, attempt => attempt === 1 ? "Classroom response" : "Native response");
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "legacy-transaction.fixture.ts")], {
		cwd: home, env, timeout: 50_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 2);
	const first = JSON.stringify(requests[0]!.messages);
	assert.equal(first.match(/Bounded archive for algebra/g)?.length, 1);
	assert.equal(first.match(/Continue my algebra/g)?.length, 1);
	const all = JSON.stringify(requests.map(request => request.messages));
	assert.doesNotMatch(all, /Native cannot|Unidentified first prompt|learnharnessLegacySource|fixture-app-input|a{64}/);
	assert.match(JSON.stringify(requests[1]!.messages), /Native after classroom acknowledgement/);
});
