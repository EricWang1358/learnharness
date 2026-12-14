import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { tutorFixture } from "../../tests/dsh/upstream.ts";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("H50–H52: native queue, steering and dismissal preserve classroom receipts", { timeout: 60_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, index => [
		"Step one.", "Step two.", "Separate example.", "Continued.",
		[{ question: "1+1?" }], "New topic.", "Resumed.",
	][index - 1]);
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "native.fixture.ts")], {
		cwd: home, env, timeout: 50_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 7);
	assert.match(JSON.stringify(requests[6]!.messages), /Skip this quiz.*New topic.*Resume after skip/);
	assert.match(JSON.stringify(requests[1]!.messages), /Step one.*Explain step two/);
	assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /Queue a separate example/);
	assert.match(JSON.stringify(requests[2]!.messages), /Step two.*Queue a separate example/);
	assert.match(JSON.stringify(requests[3]!.messages), /Separate example.*Continue classroom/);
});

test("H45: fork only the settled classroom prefix and resume the branch independently", { timeout: 75_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, index =>
		["shared answer", "empty fork answer", undefined, "branch answer", "restored answer", undefined, "peer answer"][index - 1]);
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "fork.fixture.ts")], {
		cwd: home, env, timeout: 60_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 7);
	assert.match(JSON.stringify(requests[6]!.messages), /restored answer.*classroom peer/);
	assert.doesNotMatch(JSON.stringify(requests[6]!.messages), /native pending/);
	assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /shared question|shared answer/);
	for (const step of [3, 4]) {
		const history = JSON.stringify(requests[step]!.messages);
		for (const phrase of ["shared question", "shared answer", "branch question"]) {
			assert.equal(history.split(phrase).length - 1, 1, phrase);
		}
		assert.doesNotMatch(history, /unfinished question|empty fork/);
		assert.ok(requests[step]!.tools.some(tool => tool.function.name === "web_fetch"));
	}
	assert.match(JSON.stringify(requests[4]!.messages), /branch answer/);
});

test("H1–H7: the real DSH host isolates lessons, retries a step and resumes after process exit", {
	timeout: 120_000,
}, async t => {
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return 429;
		if (attempt === 2) return "first reply";
		if (attempt === 4) return [{ question: "2+2?" }];
		if (attempt === 5) return [{ question: "2+2?" }, { question: "3+3?" }];
		return "next reply";
	});
	const run = async (phase: string) => {
		await promisify(execFile)(process.execPath, [join(import.meta.dirname, "lesson.fixture.ts"), phase], {
			cwd: home, env, timeout: 50_000, windowsHide: true, signal: t.signal,
		});
	};

	await run("new");
	assert.equal(requests.length, 5);
	assert.match(JSON.stringify(requests[1]!.messages), /algebra {{literal}}/);
	assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /biology/);
	assert.match(JSON.stringify(requests[2]!.messages), /biology/);
	assert.doesNotMatch(JSON.stringify(requests[2]!.messages), /algebra/);
	assert.ok(requests[1]!.tools.some(tool => tool.function.name === "read"));
	assert.ok(requests[1]!.tools.some(tool => tool.function.name === "probe"));
	assert.ok(!requests[2]!.tools.some(tool => tool.function.name === "probe"));
	// H37: preserve even tools introduced by a future DSH preset.
	const native = requests[2]!.tools.map(tool => tool.function.name);
	assert.deepEqual(requests[1]!.tools.map(tool => tool.function.name).filter(name => name !== "probe"), native);
	assert.match(JSON.stringify(requests[4]!.messages), /Please correct the question/);
	await run("resume");
	assert.equal(requests.length, 6);
	const history = JSON.stringify(requests[5]!.messages);
	for (const phrase of ["first question", "first reply", "next question", "Learner chose four", "Learner chose six"]) {
		assert.equal(history.split(phrase).length - 1, 1, phrase);
	}
});
