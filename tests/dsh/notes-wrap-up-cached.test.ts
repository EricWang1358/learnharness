import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { join, parse, resolve } from "node:path";
import type { ChatRecord } from "../../src/core/contracts.ts";
import { AssistantQueue } from "../../src/server/dsh-assistants.ts";
import { CourseError } from "../../src/server/dsh-workspaces.ts";

test("one-off wrap-up refuses an unchanged receipt whose note is missing without regenerating it", t => {
	// All paths are strings in a fake filesystem. No fixture file, directory,
	// note synthesis, deletion, or background task is needed.
	const virtual = resolve(parse(process.cwd()).root, "__learnharness_virtual_wrap_up__");
	const journal = join(virtual, "journal");
	const tasksDir = join(journal, "tasks");
	const workspace = join(virtual, "workspace");
	const courseFolder = join(workspace, "Fixture lesson");
	const name = "Fixture lesson/课堂笔记.md";
	const note = join(courseFolder, "课堂笔记.md");
	const task = "52b00881-cdad-4929-8f19-eecb90bf7636";
	const lesson = "fixture-lesson";
	const space = { id: "fixture-space", root: workspace, name: "Synthetic", output: "unused" };
	const teacher = "fixture-last-teaching";
	const fail = () => assert.fail("No note output, write, inference or runtime should be started");
	const receipt = {
		id: task, course: lesson, spaceId: space.id, kind: "notes", file: name,
		title: "课堂笔记", directory: "Fixture lesson", request: "Synthetic completed wrap-up",
		status: "completed", checkpoint: "done", cursor: teacher, permission: "read-only",
		created: 1, updated: 2, stage: "已保存", session: "fixture-inert-session",
	};
	let present = true, busy = false, noteProbes = 0;
	const known = (file: unknown, list: readonly string[]) => {
		assert.equal(typeof file, "string");
		assert.ok(list.includes(String(file)), "No access outside the synthetic path map");
		return String(file);
	};
	t.mock.method(fs, "existsSync", (file: unknown) => (known(file, [tasksDir]), true));
	t.mock.method(fs, "readdirSync", ((file: unknown) => (known(file, [tasksDir]), [task + ".json"])) as typeof fs.readdirSync);
	t.mock.method(fs, "readFileSync", ((file: unknown) => {
		known(file, [join(tasksDir, task + ".json")]); // never read note contents
		return JSON.stringify(receipt);
	}) as typeof fs.readFileSync);
	t.mock.method(fs, "mkdirSync", fail);
	t.mock.method(fs.realpathSync, "native", ((file: unknown) => known(file, [workspace, courseFolder, note])) as typeof fs.realpathSync.native);
	t.mock.method(fs, "lstatSync", ((file: unknown) => {
		const isNote = known(file, [workspace, courseFolder, note]) === note;
		if (isNote) {
			noteProbes++;
			if (!present) return undefined;
		}
		return { isFile: () => isNote, isDirectory: () => !isNote, isSymbolicLink: () => false, nlink: 1 };
	}) as typeof fs.lstatSync);
	const prefs = { spaceId: space.id, mode: "learn", notes: false, permission: "read-only" };
	const queue = new AssistantQueue({
		courses: {
			folder: journal, read: () => ({ active: space.id, spaces: [space], courses: { [lesson]: prefs } }),
			output: fail, edit: fail,
		},
		read: () => ({ id: lesson, title: "Synthetic", messages: [
			{ id: teacher, role: "assistant", content: [{ type: "text", text: "Synthetic teaching only." }] },
		] } as ChatRecord),
		courseBusy: () => busy,
		model: fail, runtime: fail,
	} as unknown as ConstructorParameters<typeof AssistantQueue>[0]);
	t.after(() => queue.pause());

	assert.deepEqual(queue.wrapUp(lesson), { task, current: true });
	const first = noteProbes;
	present = false;
	assert.throws(() => queue.wrapUp(lesson), (error: unknown) => error instanceof CourseError &&
		error.status === 409 && /未找到上次保存的课堂笔记.*未重新生成/.test(error.message));
	assert.ok(first > 0 && noteProbes > first);
	assert.equal(queue.list().length, 1, "the existing receipt is unchanged, not replaced by a new task");
	assert.equal(queue.list()[0]?.status, "completed");
	assert.equal(prefs.notes, false, "one-off wrap-up does not opt in to ongoing notes");

	const beforeBusy = noteProbes;
	busy = true;
	assert.throws(() => queue.wrapUp(lesson), (error: unknown) => error instanceof CourseError &&
		error.status === 409 && /老师回复/.test(error.message));
	assert.equal(noteProbes, beforeBusy, "active teacher guard runs before the file check");
	busy = false;
	present = true;
	assert.deepEqual(queue.wrapUp(lesson), { task, current: true }, "the original receipt is valid again once the artifact is available");
});
