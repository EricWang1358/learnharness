import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { DraftNative } from "../../dsh-plugin/sync/answer-drafts.mjs";
import { desktopPending } from "../../src/server/dsh-answer-drafts.ts";
import { desktopProjection } from "../../src/server/dsh-sync-projection.ts";
import { cuedCheck } from "../helpers/session-query-fixtures.ts";

test("a native Main receipt clears only the confirmed occurrence, even after a display rewrite", t => {
	const temp = fs.realpathSync.native(tmpdir());
	const home = fs.mkdtempSync(join(temp, "lh-draft-receipt-"));
	t.after(() => {
		assert.equal(dirname(fs.realpathSync.native(home)), temp);
		fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
	});
	const root = join(home, "workspace");
	fs.mkdirSync(root);
	const book = <T>(fn: (b: Book) => T) => withBook(root, fn, join(home, "private"));
	const open = { ...cuedCheck, messages: cuedCheck.messages.slice(0, 4) };
	const pose = open.messages.at(-1)!;
	assert.ok(pose.role === "assistant" && pose.content[0]?.type === "toolCall");
	const native = desktopPending(open, JSON.stringify([pose.id, 0, pose.content[0].id]));
	assert.ok(native);
	assert.equal(desktopPending(open, JSON.stringify([pose.id, 1, pose.content[0].id])), undefined);
	assert.doesNotMatch(JSON.stringify(native), /correctAnswer|correctIndices|scratchpad|explanation/);
	const changed = { ...native, card: { ...native.card, options: [...native.card.options].reverse() } };
	const directory = "DSHLearn/数学";
	const course = book(b => b.publishDesktop(desktopProjection(open, directory)!).course);
	const own = (who: DraftNative) => book(b => b.drafts(course, { op: "list" }, who).own!);
	const value = { text: "", thinking: "暂存思路", confidence: 70, picks: [1], dontKnow: false, followup: "" };
	for (const who of [native, changed]) {
		const row = own(who);
		assert.ok(book(b => b.drafts(course, { op: "save", id: row.id, base: null, value }, who)).ok);
	}
	const current = own(native);
	assert.ok(book(b => b.drafts(course, { op: "claim", id: current.id, base: current.rev }, native)).ok);
	book(b => b.publishDesktop(desktopProjection(cuedCheck, directory)!));
	assert.equal(own(native).state, "closed");
	assert.equal(own(changed).state, "editing");
	assert.deepEqual(own(changed).value, value);
	assert.doesNotMatch(JSON.stringify(book(b => b.view(course))), /暂存思路/);
});
