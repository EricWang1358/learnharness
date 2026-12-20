const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { createMainUpdater, fetchMain } = require("../electron/main-updater.cjs");

const before = "1111111111-20261217T061111111Z";
const after = "2222222222-20261217T062222222Z";
function fixture(t) {
	const root = fs.mkdtempSync(join(tmpdir(), "main-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const folder = (id, base = root) => join(base, "builds", id);
	const target = id => join(folder(id), "win-unpacked", "LearnHarness DSH Main.exe");
	function create(id, base = root) {
		const dir = join(folder(id, base), "win-unpacked");
		fs.mkdirSync(join(dir, "resources"), { recursive: true });
		fs.writeFileSync(join(dir, "resources", "app.asar"), "");
		fs.writeFileSync(join(dir, "LearnHarness DSH Main.exe"), "");
	}
	create(before);
	fs.writeFileSync(join(folder(before), ".main-managed"), before);
	fs.writeFileSync(join(root, "course"), "preserve");
	const shortcuts = [{ target: target(before) }, { target: target(before) }];
	const shell = {
		readShortcutLink: i => shortcuts[i],
		writeShortcutLink(i, op, value) { shortcuts[i] = value; return true; },
	};
	const compile = async ({ temp, report }) => { report("build"); create(after, temp); return after; };
	const open = (id = before, job = compile, version) => createMainUpdater({ exe: target(id), shell, links: [0, 1], compile: job, version });
	return { open, folder, root, shortcuts, shell, target, compile };
}
test("Main alpha numbers belong to managed builds and survive restart and rollback", async t => {
	const f = fixture(t);
	const open = (id = before, version = "1.0.5") => f.open(id, f.compile, version);
	const first = open();
	assert.equal(first.state().alpha, 1);
	assert.equal(open().state().alpha, 1);
	await first.action("keep");
	await first.action("update");
	assert.equal(first.state().alpha, 1);
	const second = open(after);
	assert.equal(second.state().alpha, 2);
	assert.equal(open(after, "1.0.6").state().alpha, 1);
	await second.action("rollback");
	assert.equal(open().state().alpha, 1);
	assert.equal(open(after).state().alpha, 2);
	fs.unlinkSync(join(f.folder(before), ".main-managed"));
	assert.equal(open().state().alpha, undefined);
});

test("Main materializes only a verified descendant, never a matching short prefix", async () => {
	const tip = "a".repeat(40), parent = "b".repeat(40);
	const phases = [], commands = [];
	const cmd = async (_, args) => {
		commands.push(args[0]);
		if (args[0] === "ls-remote" || args[0] === "rev-parse") return tip;
		if (args[0] === "rev-list") return tip + "\r\n" + parent;
	};
	const run = commit => fetchMain(cmd, "src", commit, phase => phases.push(phase));
	assert.equal(await run(tip), null);
	for (const id of [undefined, tip.slice(0, 10), tip.slice(0, 39) + "b", "c".repeat(40)]) {
		assert.equal(await run(id), null);
		assert.equal(phases.at(-1), "unverified");
	}
	assert.ok(!commands.includes("checkout"));
	assert.equal(await run(parent), tip);
	assert.equal(commands.at(-1), "checkout");
});

test("an unverified Main leaves both links and rollback preferences intact", async t => {
	const f = fixture(t);
	const app = f.open(before, async ({ report }) => { report("unverified"); return null; });
	await app.action("keep");
	await app.action("update");
	assert.equal(app.state().phase, "unverified");
	assert.equal(app.state().keep, true);
	assert.ok(f.shortcuts.every(link => link.target === f.target(before)));
	assert.deepEqual(fs.readdirSync(join(f.root, "builds")), [before]);
});
test("switch, persist preference and roll back without changing the profile", async t => {
	const f = fixture(t);
	const first = f.open();
	await first.action("keep");
	await first.action("update");
	assert.equal(first.state().phase, "ready");
	assert.ok(f.shortcuts.every(link => link.target === f.target(after)));
	const next = f.open(after);
	await next.action("clean");
	assert.equal(next.state().previous, before);
	await next.action("rollback");
	assert.ok(f.shortcuts.every(link => link.target === f.target(before)));
	assert.equal(fs.readFileSync(join(f.root, "course"), "utf8"), "preserve");
});
test("retire only the managed old build after launching the verified build", async t => {
	const f = fixture(t);
	fs.mkdirSync(f.folder("other"));
	await f.open().action("update");
	assert.ok(fs.existsSync(f.folder(before)));
	await f.open(after).action("clean");
	assert.ok(!fs.existsSync(f.folder(before)));
	assert.ok(fs.existsSync(f.folder(after)));
	assert.ok(fs.existsSync(f.folder("other")));
	assert.deepEqual(fs.readdirSync(f.root).sort(), [".main-update.json", "builds", "course"]);
});
test("ignore duplicate update, expose progress, remove failed staging and restore both links", async t => {
	const f = fixture(t);
	let release;
	const pause = new Promise(resolve => { release = resolve; });
	const app = f.open(before, async args => {
		await f.compile(args);
		await pause;
		return after;
	});
	const write = f.shell.writeShortcutLink;
	f.shell.writeShortcutLink = (i, op, value) => i === 1 && value.target === f.target(after) ? false : write(i, op, value);
	const job = app.action("update");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal((await app.action("update")).phase, "build");
	release();
	await job;
	assert.equal(app.state().failed, "switch");
	assert.ok(f.shortcuts.every(link => link.target === f.target(before)));
	assert.deepEqual(fs.readdirSync(f.root).sort(), ["builds", "course"]);
	assert.deepEqual(fs.readdirSync(join(f.root, "builds")), [before]);
});
test("reject invalid build paths and never remove unmanaged versions", async t => {
	const f = fixture(t);
	const app = f.open(before, async () => "../course");
	await app.action("update");
	assert.equal(app.state().phase, "error");
	fs.unlinkSync(join(f.folder(before), ".main-managed"));
	await f.open().action("update");
	await f.open(after).action("clean");
	assert.ok(fs.existsSync(f.target(before)));
	assert.ok(fs.existsSync(join(f.root, "course")));
});
