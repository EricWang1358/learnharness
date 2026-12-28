import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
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

test("H51a: native images project into classroom input once and survive reopen", { timeout: 60_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, () => "Native image reply");
	appendFileSync(join(home, "cordis.patch.yml"), "            input: [text, image]\n");
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "native-image.fixture.ts")], {
		cwd: home, env, timeout: 50_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 2);
	const first = JSON.stringify(requests[0]!.messages);
	assert.match(first, /Native image note/);
	assert.match(first, /data:image\/webp/);
	assert.match(JSON.stringify(requests[1]!.messages), /data:image\/webp/);
});

// Fork requests can reach the tutor before the original session's request.
const forkTurns = ["shared question", "empty fork question", "unfinished question", "branch question",
	"restored branch", "native pending", "classroom peer"] as const;
type ForkTurn = typeof forkTurns[number];

function forkTutor() {
	const parent = Promise.withResolvers<void>();
	const native = Promise.withResolvers<void>();
	const seen = new Map<ForkTurn, number>();
	async function* after(started: Promise<void>, content: string) {
		// The child must not finish (and cancel its parent) before the parent
		// has reached the tutor. Keep the requests concurrent, in either order.
		await started;
		yield { content };
	}
	function reply(index: number, messages: unknown[]) {
		// A system reminder on the wire can follow the last learner input.
		for (const message of messages.toReversed()) {
			if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user") continue;
			const text = JSON.stringify(message);
			const turn = forkTurns.find(value => text.includes(JSON.stringify(value)));
			if (!turn) continue;
			if (seen.has(turn)) return "Unexpected duplicate turn";
			seen.set(turn, index - 1);
			switch (turn) {
				case "shared question": return "shared answer";
				case "empty fork question": return "empty fork answer";
				case "unfinished question": parent.resolve(); return;
				case "branch question": return { stream: after(parent.promise, "branch answer") };
				case "restored branch": return "restored answer";
				case "native pending": native.resolve(); return;
				case "classroom peer": return { stream: after(native.promise, "peer answer") };
			}
		}
		return "Unexpected turn";
	}
	return { reply, seen };
}

test("the fork tutor holds early branch and peer replies until the corresponding parent arrives", async () => {
	const { reply, seen } = forkTutor();
	const send = (turn: ForkTurn) => reply(seen.size + 1, [{ role: "user", content: turn }, { role: "user", content: "reminder" }]);
	for (const [child, parent, answer] of [
		["branch question", "unfinished question", "branch answer"],
		["classroom peer", "native pending", "peer answer"],
	] as const) {
		const response = send(child);
		assert.ok(typeof response === "object");
		let resolved = false;
		const content = response.stream.next().then(value => { resolved = true; return value; });
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(resolved, false);
		assert.equal(send(parent), undefined);
		assert.deepEqual(await content, { value: { content: answer }, done: false });
	}
});

test("H45: fork only the settled classroom prefix and resume the branch independently", { timeout: 75_000 }, async t => {
	const { reply, seen } = forkTutor();
	const { home, env, requests } = await tutorFixture(t, reply);
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "fork.fixture.ts")], {
		cwd: home, env, timeout: 60_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 7);
	assert.equal(seen.size, 7);
	const at = (turn: ForkTurn) => requests[seen.get(turn)!]!;
	assert.match(JSON.stringify(at("classroom peer").messages), /restored answer.*classroom peer/);
	assert.doesNotMatch(JSON.stringify(at("classroom peer").messages), /native pending/);
	assert.doesNotMatch(JSON.stringify(at("empty fork question").messages), /shared question|shared answer/);
	for (const step of ["branch question", "restored branch"] as const) {
		const history = JSON.stringify(at(step).messages);
		for (const phrase of ["shared question", "shared answer", "branch question"]) {
			assert.equal(history.split(phrase).length - 1, 1, phrase);
		}
		assert.doesNotMatch(history, /unfinished question|empty fork/);
		assert.ok(at(step).tools.some(tool => tool.function.name === "web_fetch"));
	}
	assert.match(JSON.stringify(at("restored branch").messages), /branch answer/);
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

test("H54g: native tools and subsequent steps wait for plugin durability", { timeout: 60_000 }, async t => {
	let marker = "";
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 4) writeFileSync(marker, "sent");
		return attempt === 5 ? "Complete" : { name: "read", input: { file_path: "document.txt" } };
	});
	marker = join(home, "model-request-4");
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "managed.fixture.ts")], {
		cwd: home, env: { ...env, LH_MANAGED_MARKER: marker },
		timeout: 50_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 7);
	for (const phrase of [
		"Fail assistant", "Fail tool result",
		"Cancel assistant acknowledgement", "Cancel tool result acknowledgement",
	]) {
		assert.equal(requests.filter(request => JSON.stringify(request.messages).includes(phrase)).length, 1, phrase);
	}
	assert.equal(requests.filter(request => JSON.stringify(request.messages).includes("Wait for acknowledgements")).length, 3);
	const toolMessage = (requests[3]!.messages as { role?: string; tool_call_id?: string; content?: unknown }[])
		.find(message => message.role === "tool" && message.tool_call_id === "read-1");
	assert.ok(toolMessage, "the native tool result keeps its call position");
	assert.match(JSON.stringify(toolMessage.content), /durable fixture/);
	assert.match(JSON.stringify(requests[4]!.messages), /durable fixture/);
});

test("H54h: isolated managed sessions keep only the supplied tools", { timeout: 60_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, attempt =>
		attempt === 1 ? { name: "read", input: { query: "needle" } } : "Isolated final");
	await promisify(execFile)(process.execPath, [join(import.meta.dirname, "managed-isolated.fixture.ts")], {
		cwd: home, env, timeout: 50_000, windowsHide: true, signal: t.signal,
	});
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0]!.tools.map(tool => tool.function.name), ["read"]);
	assert.match(JSON.stringify(requests[0]!.messages), /Isolated subagent instructions/);
	const second = JSON.stringify(requests[1]!.messages);
	assert.match(second, /isolated read result/);
	assert.doesNotMatch(second, /native preset fixture/);
});
