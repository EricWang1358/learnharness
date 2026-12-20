const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const { join, dirname, delimiter } = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const repo = "https://github.com/EricWang1358/learnharness.git";
const pattern = /^[a-f0-9]{10,40}-\d{8}T\d{9}Z$/;
const name = "LearnHarness DSH Main";

function directory(path) {
	if (!fs.lstatSync(path).isDirectory() || fs.realpathSync.native(path).toLowerCase() !== path.toLowerCase())
		throw new Error("Unexpected Main directory");
}

// Keep launch order outside disposable build directories. The Main instance
// lock serializes launches. Staged smoke tests have no managed marker.
function alphaNumber(builds, running, version) {
	if (!/^\d+\.\d+\.\d+$/.test(version)) return;
	try {
		if (fs.readFileSync(join(builds, running, ".main-managed"), "utf8") !== running) return;
		const file = join(dirname(builds), ".main-alpha-" + version + ".json");
		const ids = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
		if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && pattern.test(id))) return;
		const index = ids.indexOf(running);
		if (index >= 0) return index + 1;
		ids.push(running);
		const tmp = file + "." + require("node:crypto").randomUUID();
		fs.writeFileSync(tmp, JSON.stringify(ids), { flag: "wx" });
		fs.renameSync(tmp, file);
		return ids.length;
	} catch {
		// Missing or read-only preview metadata must not block startup or updates.
		return undefined;
	}
}

async function fetchMain(cmd, src, commit, report) {
	if (!/^[a-f0-9]{40}$/.test(commit)) { report("unverified"); return null; }
	const sha = (await cmd("git.exe", ["ls-remote", repo, "refs/heads/main"])).split(/\s/)[0];
	if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid revision");
	if (sha === commit) return null;
	report("fetch");
	// A depth-one clone cannot prove ancestry. Fetch the commit graph first,
	// then materialize only the selected tip in our new temporary directory.
	await cmd("git.exe", ["clone", "--filter=blob:none", "--no-checkout", "--branch=main", "--single-branch", "--no-tags", repo, "src"]);
	if (await cmd("git.exe", ["rev-parse", "HEAD"], src) !== sha) throw new Error("Revision changed");
	const history = await cmd("git.exe", ["rev-list", "HEAD"], src);
	if (!history.split(/\r?\n/).includes(commit)) { report("unverified"); return null; }
	await cmd("git.exe", ["checkout", "main"], src);
	return sha;
}

async function build({ temp, commit, report }) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(systemroot|windir|comspec|pathext|programfiles(\(x86\))?|programw6432|temp|tmp|userprofile|localappdata|appdata|username|processor_architecture|number_of_processors|homedrive|homepath)$/i.test(key)));
	Object.assign(env, { PATH: temp + delimiter + process.env.PATH, GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_GLOBAL: "NUL", npm_config_prefer_offline: "true", npm_config_audit: "false",
		npm_config_fund: "false", ELECTRON_SKIP_BINARY_DOWNLOAD: "1", LH_DSH_MAIN_ROOT: temp, LH_MAIN_STAGE_ONLY: "1" });
	const src = join(temp, "src");
	const cmd = async (file, args, cwd = temp, timeout = 120000) =>
		(await run(file, args, { cwd, env, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
	const sha = await fetchMain(cmd, src, commit, report);
	if (!sha) return null;
	// Never replace a local preview with a pre-updater build.
	if (!fs.existsSync(join(src, "electron", "main-updater.cjs")) ||
		!fs.readFileSync(join(src, "scripts", "package-windows-dsh.mjs"), "utf8").includes("LH_MAIN_STAGE_ONLY")) {
		report("preview");
		return null;
	}
	report("deps");
	const runtime = join(process.resourcesPath, "server", "dsh");
	const node = join(temp, "node.exe");
	fs.copyFileSync(join(runtime, "node.exe"), node);
	fs.copyFileSync(join(runtime, "LICENSE-node"), join(temp, "LICENSE"));
	const cli = (await cmd("where.exe", ["npm.cmd"])).split(/\r?\n/)
		.map(file => join(dirname(file), "node_modules", "npm", "bin", "npm-cli.js")).find(file => fs.existsSync(file));
	if (!cli) throw new Error("Missing npm");
	const npm = (...args) => cmd(node, [cli, ...args], src, 1800000);
	await npm("ci");
	await npm("run", "plugins:setup");
	await npm("--prefix", "runtime/dsh", "ci");
	report("build");
	await npm("run", "desktop:dsh:main");
	report("verify");
	const ids = fs.readdirSync(join(temp, "builds"));
	if (ids.length !== 1 || !pattern.test(ids[0]) || !sha.startsWith(ids[0].split("-")[0])) throw new Error("Unexpected output");
	return ids[0];
}

function createMainUpdater({ exe, links, shell, version, commit, compile = build }) {
	const runningDir = dirname(dirname(exe));
	const builds = dirname(runningDir);
	const running = require("node:path").basename(runningDir);
	const file = join(dirname(builds), ".main-update.json");
	const target = id => join(builds, id, "win-unpacked", name + ".exe");
	const valid = id => typeof id === "string" && pattern.test(id);
	if (!valid(running) || target(running) !== exe || require("node:path").basename(builds) !== "builds")
		throw new Error("Not a Main installation");
	directory(builds);
	const alpha = alphaNumber(builds, running, version);
	const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { keep: false, retired: [] };
	const save = data => {
		const tmp = file + "." + require("node:crypto").randomUUID();
		fs.writeFileSync(tmp, JSON.stringify(data), { flag: "wx" });
		fs.renameSync(tmp, file);
	};
	const verify = id => {
		if (!valid(id)) throw new Error("Invalid build");
		directory(join(builds, id));
		directory(dirname(target(id)));
		for (const path of [target(id), join(dirname(target(id)), "resources", "app.asar")])
			if (!fs.lstatSync(path).isFile()) throw new Error("Incomplete build");
	};
	const linked = () => links.every(path => shell.readShortcutLink(path).target.toLowerCase() === exe.toLowerCase());
	let data = read();
	let phase = "idle", busy = false, failed = "";
	const state = () => ({ phase, busy, failed, alpha, keep: !!data.keep, previous: data.keep && valid(data.previous) &&
		data.current === running && fs.existsSync(target(data.previous)) ? data.previous : null });
	const report = next => { phase = next; };
	async function clean() {
		if (!linked() || data.current !== running) return;
		for (const id of [...data.retired]) {
			if (!valid(id) || id === running || id === data.previous) continue;
			const path = join(builds, id);
			if (fs.existsSync(path)) {
				directory(path);
				const marker = join(path, ".main-managed");
				if (!fs.existsSync(marker) || fs.readFileSync(marker, "utf8") !== id) continue;
				// Windows refuses to rename an in-use executable. Never partially remove a live build.
				const binary = target(id);
				if (fs.existsSync(binary)) fs.renameSync(binary, binary + ".retired");
				await fs.promises.rm(path, { recursive: true, force: true, maxRetries: 2 });
			}
			data.retired = data.retired.filter(value => value !== id);
			save(data);
		}
	}
	function activate(id) {
		verify(id);
		if (!linked()) throw new Error("Main shortcut changed");
		const old = links.map(path => shell.readShortcutLink(path));
		const next = { keep: data.keep, current: id, previous: data.keep ? running : null,
			retired: [...new Set([...data.retired, data.previous, data.keep ? null : running].filter(v => valid(v) && v !== id))] };
		try {
			for (const path of links) {
				const binary = target(id);
				if (!shell.writeShortcutLink(path, "update", { target: binary, cwd: dirname(binary), icon: binary, iconIndex: 0,
					description: name + " " + id }) || shell.readShortcutLink(path).target.toLowerCase() !== binary.toLowerCase())
					throw new Error("Shortcut failed");
			}
			save(next);
			data = next;
		} catch (error) {
			links.forEach((path, i) => shell.writeShortcutLink(path, "update", old[i]));
			throw error;
		}
		report("ready");
	}
	async function action(op) {
		if (busy || op === "get" || phase === "ready") return state();
		if (!["update", "rollback", "keep", "discard", "clean"].includes(op)) throw new Error("Unknown action");
		busy = true;
		failed = "";
		let temp;
		try {
			report("clean");
			data = read();
			if (!linked()) { report("ready"); return; }
			if (op === "keep" || op === "discard") {
				data.keep = op === "keep";
				if (!data.keep && data.previous) {
					data.retired.push(data.previous);
					data.previous = null;
				}
				save(data);
			}
			await clean();
			report("idle");
			if (op === "rollback" && state().previous) {
				report("switch");
				activate(data.previous);
			}
			if (op === "update") {
				report("check");
				temp = fs.mkdtempSync(join(dirname(builds), ".main-stage-"));
				const id = await compile({ temp, running, commit: commit?.startsWith(running.split("-")[0]) ? commit : undefined, report });
				if (!id) { if (phase === "check") report("latest"); return; }
				if (!valid(id)) throw new Error("Invalid output");
				const output = join(temp, "builds", id);
				directory(output);
				fs.writeFileSync(join(output, ".main-managed"), id, { flag: "wx" });
				fs.renameSync(output, join(builds, id));
				report("switch");
				try { activate(id); }
				catch (error) { fs.renameSync(join(builds, id), output); throw error; }
			}
		} catch {
			failed = phase;
			report("error");
		} finally {
			if (temp) {
				const result = phase;
				report("clean");
				try { directory(temp); await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
				catch { failed = "clean"; }
				report(result);
			}
			busy = false;
		}
		return state();
	}
	return { action, state };
}
module.exports = { createMainUpdater, fetchMain };
