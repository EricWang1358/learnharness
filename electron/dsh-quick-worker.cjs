"use strict";

// Executed by the already installed, verified DSH Node. The old Electron
// process can keep teaching until the staging process is explicitly armed.
// The renderer never chooses an executable, path, hash or launch command.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");
const { brotliDecompressSync } = require("node:zlib");
const {
	EXE, ASAR, CATALOG, SERVER, BLOCK, hash, fingerprint, check, directory, member,
	inventory, groups, catalog, validDescriptor,
} = require("./dsh-quick-files.cjs");

function digest(file) {
	const h = createHash("sha256");
	const fd = fs.openSync(file, "r");
	try {
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		let n;
		while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) h.update(buffer.subarray(0, n));
		return h.digest("hex");
	} finally { fs.closeSync(fd); }
}

function unpack(part, file, limit) {
	const raw = fs.readFileSync(file);
	check(raw.length === part.size && hash(raw) === part.hash);
	return brotliDecompressSync(raw, { maxOutputLength: Math.max(1, limit) });
}

function rebuildExe(source, target, exe) {
	check(fs.statSync(source).size === exe.size && Array.isArray(exe.blocks) && exe.blocks.length <= 256, "DSH_QUICK_LOCAL");
	fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
	const fd = fs.openSync(target, "r+");
	try {
		for (const [offset, encoded] of exe.blocks) {
			const data = Buffer.from(encoded, "base64");
			check(Number.isSafeInteger(offset) && offset >= 0 && offset % BLOCK === 0 &&
				data.length === Math.min(BLOCK, exe.size - offset));
			check(fs.writeSync(fd, data, 0, data.length, offset) === data.length);
		}
		fs.fsyncSync(fd);
	} finally { fs.closeSync(fd); }
	check(digest(target) === exe.hash, "DSH_QUICK_LOCAL");
}

// Inspect the actual local runtime in the background, including native
// modules. A matching version string alone is never sufficient.
function prepare(root, stage, local, version, descriptor) {
	directory(root);
	directory(stage);
	check(validDescriptor(descriptor) && descriptor.runtime === local.runtime && local.version !== version);
	const read = (i, limit) => unpack(descriptor.parts[i], member(stage, i + ".br"), limit);
	const core = JSON.parse(read(0, 48 * 1024 * 1024));
	check(core.version === version && core.runtime === local.runtime);
	const previous = fs.readFileSync(member(root, CATALOG));
	check(hash(previous) === local.catalog, "DSH_QUICK_LOCAL");
	const before = catalog(previous, local.version, local.runtime);
	const data = Buffer.from(core.catalog, "base64");
	const after = catalog(data, version, local.runtime);
	const actual = inventory(directory(path.dirname(member(root, SERVER + ".lh-ready"))), local.electron);
	check(actual.runtime === local.runtime && actual.node === local.node &&
		fingerprint(actual.files) === fingerprint(before.files), "DSH_QUICK_LOCAL");
	for (const [name, expected] of core.shell) {
		check(!name.startsWith(SERVER) && digest(member(root, name)) === expected, "DSH_QUICK_LOCAL");
	}

	const old = new Map(before.files.map(([name, sha]) => [name, sha]));
	const next = groups(after.files);
	const previousGroups = groups(before.files);
	const files = [];
	const add = (name, from, to, bytes) => {
		if (from === to) return;
		const id = String(files.length);
		const file = member(root, name);
		check(from || !fs.existsSync(file), "DSH_QUICK_LOCAL");
		if (bytes) {
			check(hash(bytes) === to);
			fs.writeFileSync(member(stage, id + ".new"), bytes, { flag: "wx" });
		}
		files.push({ id, name, from, to });
	};

	const exe = member(root, EXE);
	const currentExe = digest(exe);
	if (currentExe !== core.exe.hash) {
		rebuildExe(exe, member(stage, "0.new"), core.exe);
		add(EXE, currentExe, core.exe.hash);
	}
	const asar = Buffer.from(core.asar, "base64");
	check(asar.length > 0);
	add(ASAR, digest(member(root, ASAR)), hash(asar), asar);
	add(CATALOG, local.catalog, hash(data), data);
	for (const [i, rows] of next.entries()) {
		const content = fingerprint(rows);
		check(content === descriptor.parts[i + 1].content);
		const reuse = content === fingerprint(previousGroups[i]);
		const expected = rows.reduce((sum, row) => sum + row[2], 0);
		const bytes = reuse ? null : read(i + 1, expected);
		if (!reuse) check(bytes.length === expected);
		let offset = 0;
		for (const [name, sha, size] of rows) {
			add(SERVER + name, old.get(name), sha, bytes?.subarray(offset, offset + size));
			offset += size;
			old.delete(name);
		}
	}
	for (const [name, sha] of old) add(SERVER + name, sha, null);
	check(files.length && files.some(f => f.name === ASAR));
	const plan = { root, stage, version, files };
	verify(plan);
	return plan;
}

function verify({ root, stage, files }) {
	directory(root);
	directory(stage);
	for (const { id, name, from, to } of files) {
		const dest = member(root, name);
		check(from ? digest(dest) === from : !fs.existsSync(dest), "DSH_QUICK_LOCAL");
		if (to) check(digest(member(stage, id + ".new")) === to);
	}
}

async function move(from, to) {
	for (let i = 0; ; i++) {
		try {
			check(!fs.lstatSync(to, { throwIfNoEntry: false }), "DSH_QUICK_LOCAL");
			fs.renameSync(from, to);
			return;
		} catch (error) {
			if (!["EBUSY", "EPERM", "EACCES"].includes(error.code) || i >= 40) throw error;
			await wait(100);
		}
	}
}

// All renames are on the installation volume. Do not discard the old files
// until the replacement reports a successfully loaded classroom window.
async function activate(plan, launch) {
	const { root, stage, files } = plan;
	const moved = [];
	verify(plan);
	fs.writeFileSync(member(stage, "transaction.json"), JSON.stringify(files), { flag: "wx", flush: true });
	try {
		// Withdraw the exe and the readiness marker first. Restore them last.
		const marker = SERVER + ".lh-ready";
		const order = [...files].sort((a, b) => priority(a.name) - priority(b.name));
		function priority(name) { return name === EXE ? 0 : name === marker ? 1 : 2; }
		for (const f of order) {
			const file = member(root, f.name, true);
			if (f.from) await move(file, member(stage, f.id + ".old"));
			moved.push(f);
			if (f.to && priority(f.name) === 2) {
				await move(member(stage, f.id + ".new"), file);
				f.placed = true;
			}
		}
		for (const f of order.filter(f => priority(f.name) < 2).reverse()) {
			await move(member(stage, f.id + ".new"), member(root, f.name));
			f.placed = true;
		}
		await launch();
	} catch (cause) {
		if (cause.code === "DSH_QUICK_RECOVERY") throw cause;
		try {
			for (const f of moved.filter(f => f.placed)) {
				const file = member(root, f.name);
				check(digest(file) === f.to);
				await move(file, member(stage, f.id + ".new"));
			}
			for (const f of moved.reverse()) {
				if (f.from) await move(member(stage, f.id + ".old"), member(root, f.name));
			}
		} catch (error) {
			throw Object.assign(new Error("Retained update backups", { cause: error }), { code: "DSH_QUICK_RECOVERY" });
		}
		throw cause;
	}
}

function alive(pid) {
	try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

async function exitBarrier(pid) {
	for (let i = 0; i < 300; i++) {
		if (!alive(pid)) return;
		await wait(50);
	}
	throw new Error("Previous application is still running");
}

// The child starts only the fixed sibling executable. The new desktop
// acknowledges after both its local service and its first window load.
function openDesktop(plan, rollback) {
	const { root, stage, version } = plan;
	const child = spawn(member(root, EXE), [], {
		detached: true, cwd: root, stdio: "ignore", windowsHide: false,
		env: { ...process.env, [rollback ? "LH_DSH_ROLLED_BACK" : "LH_DSH_QUICK_START"]: rollback ? version : path.basename(stage) },
	});
	return new Promise((resolve, reject) => {
		let timer;
		const finish = error => {
			clearInterval(timer);
			child.unref();
			if (error) reject(error);
			else resolve();
		};
		child.once("error", finish);
		child.once("spawn", () => {
			if (rollback) return finish();
			const deadline = Date.now() + 90_000;
			timer = setInterval(() => {
				try {
					const ready = member(stage, "ready");
					if (fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === version) return finish();
					if (child.exitCode !== null || child.signalCode) return finish(new Error("Replacement exited before opening"));
					// Never overwrite the files of a live, possibly slow instance.
					if (Date.now() >= deadline) return finish(Object.assign(new Error("Startup unconfirmed"), { code: "DSH_QUICK_RECOVERY" }));
				} catch (error) { finish(Object.assign(error, { code: "DSH_QUICK_RECOVERY" })); }
			}, 75);
		});
	});
}

async function cleanup(stage) {
	if (!/^\.dsh-quick-[a-zA-Z0-9]{6}$/.test(path.basename(stage))) return;
	directory(stage);
	// Flat, self-created scratch area only. Never recursively remove a tree.
	for (const name of fs.readdirSync(stage)) {
		if (/^(?:[0-9]+\.(?:br|old|new)|ready|transaction\.json|dsh-quick-(?:files|worker)\.cjs)$/.test(name)) {
			await fs.promises.unlink(member(stage, name));
		}
	}
	await fs.promises.rmdir(stage);
}

async function finishUpdate(plan, open = openDesktop) {
	try {
		await activate(plan, () => open(plan, false));
	} catch (error) {
		if (error.code === "DSH_QUICK_RECOVERY") return false;
		await open(plan, true);
	}
	return true;
}

function worker() {
	const stage = directory(__dirname);
	const root = directory(path.dirname(path.dirname(stage)));
	check(process.connected && /^\.dsh-quick-[a-zA-Z0-9]{6}$/.test(path.basename(stage)) &&
		path.dirname(stage) === path.join(root, "resources") && process.execPath === member(root, SERVER + "dsh/node.exe"));
	const owner = process.ppid;
	let plan, verified = false, armed = false;
	const reply = payload => {
		if (process.connected) process.send(payload, () => {});
	};
	process.on("message", message => {
		try {
			if (message.op === "prepare" && !plan) {
				plan = prepare(root, stage, message.local, message.version, message.descriptor);
			} else if (message.op === "verify" && plan && !armed) {
				verify(plan);
				verified = true;
			} else if (message.op === "arm" && verified && !armed) {
				armed = true;
			} else check(false);
			reply({ ok: message.op });
		} catch (error) {
			reply({ error: error.code || "DSH_QUICK_INVALID" });
		}
	});
	process.once("disconnect", async () => {
		try {
			if (armed) {
				await exitBarrier(owner);
				if (!await finishUpdate(plan)) return;
			}
			await cleanup(stage);
		} catch { /* Preserve any unrecovered files if the OS denies a move. */ }
	});
}

if (require.main === module) worker();
module.exports = { prepare, verify, activate, digest, finishUpdate, cleanup };
