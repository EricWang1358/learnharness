import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { cp, copyFile, mkdir, open, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadLayeredEnv } from "@deepseek-ai/dsh-app-boot";
import { runProfile } from "@deepseek-ai/dsh/profile-boot";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { AgentHandle } from "@deepseek-ai/dsh-agent";
import type * as Provider from "./owned-jsonl-writer-provider.ts";
import { protectedCourseTools } from "./private-course-tools.ts";
import { startHost } from "./host.ts";
import { createPrivateNativeLessonFiles } from "./private-native-lesson-files.ts";
import type { NativeLessonProfile } from "./lesson-writer.ts";
import { tutorFixture } from "../../tests/dsh/upstream.ts";

const mode = "--synthetic-owned-default-jsonl";
const transition = "--synthetic-owned-teaching-transition";
const nativeTransition = "--synthetic-original-held-file";
const nativeRevoked = "--synthetic-original-held-file-revoked";
const interveningWriter = "--synthetic-intervening-writer";
const failedDiagnosis = "--synthetic-failed-diagnosis";
const failedTeacher = "--synthetic-failed-teacher";
const changedModel = "--synthetic-changed-model";
const lostProfile = "--synthetic-revoked-profile";
const lostDuringSave = "--synthetic-lost-during-save";
const changedDuringSave = "--synthetic-changed-during-save";
const refuseMode = "--synthetic-existing-owned-jsonl";
const id = SessionId("chat_owned_6031aab9");
const selection = { provider: "classroom", model: "tutor" };
const inputId = "isolated-explicit-save";
const basename = "tree-owned.md";
const note = "# 二叉树\n\n高度沿最长路径按边数计。\n";
const plan = [
	{ name: "write", input: { file_path: basename, content: note } },
	{ name: "present", input: { files: [{ path: basename }] } },
	"已保存本课笔记。",
] as const;

const teachingPlan = [
	{ name: "probe", input: {} },
	{ name: "probe_done", text: "D 是孙节点，不是 A 的直接孩子。", input: {} },
	{ name: "quiz", input: {} },
	"正确，树高是两条边。",
	plan[0], 429 as const, plan[1], plan[2],
];

async function copyRuntime(home: string) {
	const source = import.meta.dirname;
	const app = join(home, "isolated-packaged-app");
	const runtime = join(app, "dist", ".lh-private-beta-qa-On1a8Q", "win-unpacked", "resources", "server", "dsh");
	const installed = await realpath(join(source, "node_modules"));
	const material = join(runtime, "node_modules");
	await mkdir(join(material, "@deepseek-ai"), { recursive: true });
	await copyFile(resolve(source, "../../package-lock.json"), join(app, "package-lock.json"));
	await copyFile(join(source, "package-lock.json"), join(runtime, "package-lock.json"));
	for (const item of await readdir(installed, { withFileTypes: true })) {
		if (item.name === "@deepseek-ai" || item.name.startsWith(".")) continue;
		await symlink(join(installed, item.name), join(material, item.name), item.isDirectory() ? "dir" : "file");
	}
	for (const item of await readdir(join(installed, "@deepseek-ai"), { withFileTypes: true })) {
		const original = join(installed, "@deepseek-ai", item.name);
		const target = join(material, "@deepseek-ai", item.name);
		if (item.name === "dsh-session-persistence-jsonl") await cp(original, target, { recursive: true, force: false, errorOnExist: true });
		else await symlink(await realpath(original), target, "dir");
	}
	for (const file of ["owned-jsonl-writer-provider.ts", "lesson-writer.ts", "markdown-artifact.ts"]) {
		await copyFile(join(source, file), join(runtime, file));
	}
	const { stageDshJsonlWriter, inspectStagedDshJsonlWriter } = await import("../../scripts/dsh-jsonl-writer-stage.mjs");
	const writer = stageDshJsonlWriter(app, runtime);
	assert.deepEqual(inspectStagedDshJsonlWriter(runtime), writer);
	return join(runtime, "owned-jsonl-writer-provider.ts");
}

async function isolated() {
	let stage = "inputs";
	let host: Awaited<ReturnType<typeof runProfile>> | undefined;
	let handle: AgentHandle | undefined;
	try {
		const filename = process.argv[3], dshRoot = process.argv[4];
		assert.ok(filename && dshRoot && await realpath(filename) === filename);
		assert.equal(process.cwd(), join(dshRoot, "workspace"));
		assert.equal(process.env.DSH_HOME, join(dshRoot, "home"));
		const owner = new AbortController();
		const provider = await import(pathToFileURL(filename).href) as typeof Provider;
		stage = "prepare";
		const binding = await provider.prepareOwnedJsonlWriterProvider(Object.freeze({
			dshRoot, lifetime: owner.signal, isCurrent: () => !owner.signal.aborted,
		}));
		stage = "owned-profile";
		host = await runProfile({ environment: loadLayeredEnv("dsh"), profile: "web",
			args: ["--host", "127.0.0.1", "--port", "0", "--no-open"], patchFiles: [] });
		const { ctx } = host;
		const policy = protectedCourseTools(ctx, process.cwd());
		const scope = await policy.prepare(id, false);
		const agentPreset = (await ctx.agentPresets.resolve()).id;
		const agentOptions = await ctx.llm.resolveCallConfig(selection);
		stage = "exact-fresh-agent";
		const lane = await binding.createFresh(ctx, { sessionId: id, agentPreset, agentOptions, async setup(child, agent) {
			await ctx.agentPresets.mount(child, agentPreset);
			scope.configure(child, []);
			scope.bind(child, agent, []);
			policy.bind(agent, scope);
		} });
		handle = lane.handle;
		const agent = handle.agent;
		agent.model.select(selection);
		assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name).sort(), ["present", "write"]);
		const message = Object.freeze(createUserMessage({ source: { kind: "user", learnharnessInputId: inputId },
			content: [{ type: "text", text: "Save and present the synthetic binary-tree note." }] }));
		const request = new AbortController();
		stage = "turn-registration";
		const turn = lane.beginTurn(message, request.signal);
		assert.ok(turn);
		const nativeSignal = AbortSignal.any([turn.lifetime]);
		const off = agent.ctx.on("agent/inbox/claimed", input => {
			if (input.agent === agent && input.message.id === message.id) scope.claim(message.id, input.turn);
		});
		stage = "stock-lesson";
		scope.begin(message.id, true);
		try {
			agent.followup(message);
			await agent.whenIdle();
		} finally { scope.end(); await off(); }
		const claimed = turn.claimedTurn();
		assert.ok(claimed);
		const rows = await agent.session.readEvents();
		const final = rows.findLast(row => row.type === "assistant/message" && row.data.turn === claimed && !row.data.interrupted);
		assert.ok(final?.type === "assistant/message");
		assert.equal(final.data.message.content.map(block => block.type === "text" ? block.text : "").join(""), plan[2]);
		assert.equal(await readFile(join(scope.path, basename), "utf8"), note);
		stage = "ordinary-esm-cut";
		const lookup = { sessionId: id, inputId, replyId: final.data.message.id, view: "managed-dsh" as const };
		const certified = await turn.certify(lookup, nativeSignal, request.signal);
		assert.ok(certified && certified.isCurrent());
		assert.equal(certified.through, agent.session.seq);
		assert.equal(certified.lifetime, nativeSignal);
		assert.equal(certified.citation.sha256, createHash("sha256").update(note, "utf8").digest("hex"));
		assert.equal(await turn.certify(lookup, nativeSignal, request.signal), undefined);
		stage = "new-turn-revokes-original";
		agent.session.append("turn/start", { turn: claimed + 1 });
		agent.session.append("turn/end", { turn: claimed + 1, reason: { kind: "completed" } });
		assert.equal(certified.isCurrent(), false);
		assert.equal(nativeSignal.aborted, true);
		await handle.dispose();
		handle = undefined;
		assert.equal(ctx.agents.get(id), undefined);
		await host.shutdown.shutdown(0);
		console.log("owned-writer-provider=verified");
	} catch {
		console.error("owned-writer-provider=blocked:" + stage);
		await handle?.dispose().catch(() => undefined);
		await host?.shutdown.shutdown(1).catch(() => undefined);
		process.exitCode = 1;
	}
}

// Fold the test-only POSIX carrier through the actual writer and DSH tool
// scheduler. It uses a real held FileHandle and separate durable writer;
// its path and uid checks are not evidence about NTFS or Windows owners.
function retainedLinuxCourse(root: string, owner: AbortController, isCurrent: () => boolean, scenario: string) {
	let opens = 0, creates = 0, reads = 0, closed = 0, courseClosed = 0;
	const reached = Promise.withResolvers<void>(), releaseRead = Promise.withResolvers<void>();
	const profile: NativeLessonProfile = Object.freeze({
		dshRoot: root, lifetime: owner.signal, isCurrent,
		async createCourse(sessionId, signal) {
			assert.equal(++opens, 1);
			signal.throwIfAborted();
			const cwd = join(root, "workspace", sessionId);
			await mkdir(cwd, { mode: 0o700 });
			const dir = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			const stat = await dir.stat({ bigint: true });
			let stopped = false;
			const owned = () => {
				try {
					const named = lstatSync(cwd, { bigint: true });
					return !stopped && !signal.aborted && isCurrent() && named.isDirectory() &&
						named.dev === stat.dev && named.ino === stat.ino;
				} catch { return false; }
			};
			return Object.freeze({
				sessionId, cwd, lifetime: owner.signal, isCurrent: owned,
				async createAndHold({ name, bytes, signal: request }) {
					assert.equal(++creates, 1);
					if (scenario === nativeRevoked) {
						reached.resolve();
						await releaseRead.promise;
					}
					if (request.aborted || !owned()) return;
					const path = join(cwd, name);
					const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
					try {
						await file.writeFile(bytes);
						await file.sync();
						const made = await file.stat({ bigint: true });
						const identity = Object.freeze({
							volume: made.dev.toString(16).padStart(16, "0"), fileId: made.ino.toString(16).padStart(32, "0"),
						});
						const sha256 = createHash("sha256").update(bytes).digest("hex");
						let retiring: Promise<boolean> | undefined, operation: Promise<unknown> | undefined;
						let usable = true;
						const current = () => {
							try {
								const named = lstatSync(path, { bigint: true });
								usable &&= owned() && !retiring && named.isFile() && named.dev === made.dev &&
									named.ino === made.ino && named.nlink === 1n && named.size === made.size;
							} catch { usable = false; }
							return usable;
						};
						return Object.freeze({
							name, size: bytes.byteLength, sha256, identity, isCurrent: current,
							async read(readSignal: AbortSignal) {
								if (operation || readSignal.aborted || !current()) return;
								const settled = Promise.withResolvers<void>();
								operation = settled.promise;
								try {
									if (++reads === 2) {
										reached.resolve();
										await releaseRead.promise;
									}
									if (readSignal.aborted || !current()) return;
									const result = Buffer.alloc(bytes.byteLength + 1);
									const { bytesRead } = await file.read(result, 0, result.length, 0);
									if (bytesRead === bytes.byteLength && !readSignal.aborted && current()) {
										return Object.freeze({ identity, bytes: result.subarray(0, bytesRead) });
									}
								} finally {
									operation = undefined;
									settled.resolve();
								}
							},
							stop() {
								usable = false;
								return retiring ??= (async () => {
									await operation;
									await file.close();
									closed++;
									return true;
								})();
							},
						});
					} catch (error) { await file.close(); throw error; }
				},
				async stop() {
					if (!stopped) {
						stopped = true;
						await dir.close();
						courseClosed++;
					}
					return true;
				},
			});
		},
	});
	return { profile, reached: reached.promise, continue: releaseRead.resolve,
		counts: () => ({ opens, creates, reads, closed, courseClosed }) };
}

async function teachingTransition(scenario: string) {
	let stage = "profile";
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	try {
		const filename = process.argv[3], dshRoot = process.argv[4];
		assert.ok(filename && dshRoot && await realpath(filename) === filename);
		const owner = new AbortController();
		const writerModule = await import(pathToFileURL(filename).href) as typeof Provider;
		let currentProfile = true;
		const isCurrent = () => currentProfile && !owner.signal.aborted;
		const carrier = scenario === nativeTransition || scenario === nativeRevoked
			? retainedLinuxCourse(dshRoot, owner, isCurrent, scenario) : undefined;
		const native = carrier && createPrivateNativeLessonFiles(carrier.profile);
		const provider = await writerModule.prepareOwnedJsonlWriterProvider(carrier?.profile ?? Object.freeze({
			dshRoot, lifetime: owner.signal, isCurrent,
		}));
		const saves: Provider.OwnedJsonlWriterTurn[] = [];
		const binding = Object.freeze({ provider, native, onSave: (turn: Provider.OwnedJsonlWriterTurn) => { saves.push(turn); } });
		await assert.rejects(startHost(undefined, false, true, false, binding), /Invalid private classroom tools mode/);
		if (carrier) {
			const sameFields = createPrivateNativeLessonFiles(Object.freeze({ ...carrier.profile }));
			await assert.rejects(startHost(undefined, false, true, true, Object.freeze({ ...binding, native: sameFields })),
				/Invalid private classroom tools mode/);
			await sameFields.stop();
		}
		host = await startHost(undefined, false, true, true, binding);
		const { ctx } = host;
		const tool = (name: string) => ({
			name, description: name, parameters: { type: "object", properties: {} },
			async execute() {
				return name === "probe_done" ? { text: "diagnosis complete", conclude: true, detailsJson: JSON.stringify({ ok: scenario !== failedDiagnosis }) }
					: { text: "question", waitForAnswer: true };
			},
		});
		const spec = { sessionId: id, instructions: "Teach binary trees.", model: selection };
		const probe = { ...spec, tools: ["probe", "probe_done"].map(tool) };
		const teach = { ...spec, tools: ["quiz", "plan_init"].map(tool) };
		const answer = (seq: number, id: string, text: string) => [{ seq, id, content: [{ type: "text" as const, text }] }];
		stage = "new-diagnostic";
		await assert.rejects(host.openLesson(teach, true), /Private lesson is unavailable/);
		const first = await host.openLesson(probe);
		const old = ctx.agents.get(id);
		assert.ok(old);
		await first.prompt({ text: "诊断我对二叉树的理解。", inputId: "first-diagnostic" });
		const question = first.questions[0];
		assert.ok(question && question.name === "probe");
		await first.answer(answer(question.seq, "wrong", "三个直接孩子。"));
		const prefix = await old.session.readEvents();
		assert.equal(prefix.at(-1)?.type, "turn/end");
		assert.equal(provider.permits(ctx, id, true), false);
		stage = "release-diagnostic";
		await Promise.all([first.close(), first.close()]);
		assert.equal(ctx.agents.get(id), undefined);
		assert.equal(ctx.sessions.get(id), undefined);
		const revokeAtWrite = scenario === lostDuringSave || scenario === changedDuringSave;
		if (scenario !== transition && !revokeAtWrite && !carrier) {
			// A completed call with ok:false cannot authorize a handoff.
			assert.equal(provider.permits(ctx, id, true), scenario !== failedDiagnosis);
			if (scenario === interveningWriter) {
				stage = "different-unmodified-writer";
				// A competing write lease voids the handoff even if it
				// appends no rows and releases before our own resume.
				const foreign = await ctx.sessionPersistence.open(id, "write");
				try { assert.equal(provider.permits(ctx, id, true), false); }
				finally { await foreign.close(); }
			} else if (scenario === changedModel) {
				stage = "changed-model";
				let setups = 0;
				await assert.rejects(provider.resumeTeacher(ctx, {
					sessionId: id, agentOptions: { ...selection, model: "different-route" }, setup() { setups++; },
				}), /DSH journal writer is unavailable/);
				assert.equal(setups, 0);
			} else if (scenario === lostProfile) {
				stage = "revoked-owner";
				owner.abort();
			} else if (scenario === failedTeacher) {
				stage = "wrong-teacher-tools";
				await assert.rejects(host.openLesson({ ...teach, tools: [tool("plan_init")] }, true),
					/DSH journal writer is unavailable/);
			}
			stage = "spent-handoff";
			assert.equal(provider.permits(ctx, id, true), false);
			await assert.rejects(host.openLesson(teach, true), /Private lesson is unavailable/);
			await assert.rejects(host.openLesson(probe), /Private lesson is unavailable/);
			assert.equal(ctx.agents.get(id), undefined);
			assert.equal(ctx.sessions.get(id), undefined);
			assert.deepEqual(await readdir(join(process.cwd(), id)), []);
			assert.equal(saves.length, 0);
			await host.close();
			console.log("owned-writer-provider=verified");
			return;
		}
		assert.equal(provider.permits(ctx, id, true), true);
		assert.equal(provider.permits(ctx, id, false), false);
		const other = SessionId("chat_other_1a2b3c4d");
		await assert.rejects(host.openLesson({ ...teach, sessionId: other }, true), /Private lesson is unavailable/);
		await assert.rejects(host.openLesson({ ...teach, sessionId: other }), /Private lesson is unavailable/);
		stage = "resume-teacher";
		const opening = host.openLesson(teach, true);
		await assert.rejects(host.openLesson(teach, true), /already active/);
		const second = await opening;
		const current = ctx.agents.get(id);
		assert.ok(current && current !== old && current.session !== old.session);
		assert.equal(current.session.firstLiveSeq, prefix.length);
		const reopened = await current.session.readEvents();
		assert.deepEqual(reopened.slice(0, prefix.length), prefix);
		assert.deepEqual(reopened.slice(prefix.length).map(row => row.type), ["session/end-seed"]);
		assert.equal(provider.permits(ctx, id, true), false);
		await first.close();
		await assert.rejects(ctx.sessions.flush(old.session), /not live/u);
		await assert.rejects(ctx.sessionPersistence.open(id, "write"), { name: "SessionAlreadyOwnedError" });
		await assert.rejects(first.prompt("stale"), /unavailable/);
		stage = "second-card";
		await second.prompt("再出一题。");
		const card = second.questions[0];
		assert.ok(card && card.name === "quiz");
		await assert.rejects(second.answer(answer(question.seq, "stale", "三个直接孩子。")), /pending/);
		assert.equal(await second.answer(answer(card.seq, "right", "两条边。")), "正确，树高是两条边。");
		const replyId = second.result("").steps.at(-1)?.response.id;
		assert.ok(replyId);
		const confirmation = { text: "请保存本课二叉树笔记。", inputId, saveMarkdown: { courseId: id, replyId } };
		stage = "refuse-invalid-save";
		await assert.rejects(second.prompt({ ...confirmation, saveMarkdown: { courseId: other, replyId } }), /Invalid classroom note/);
		await assert.rejects(second.prompt({ ...confirmation, saveMarkdown: { courseId: id, replyId: "stale" } }), /Invalid classroom note/);
		assert.throws(() => second.prompt({ ...confirmation, sideUpdates: [] }), /Invalid classroom note/);
		assert.equal(saves.length, 0);
		if (revokeAtWrite) {
			stage = "revoke-before-write";
			let revoked = 0;
			const off = ctx.on("session/event", (session, event) => {
				if (session !== current.session || event.type !== "tool/call" || event.data.name !== "write") return;
				revoked++;
				if (scenario === lostDuringSave) owner.abort();
				else currentProfile = false;
			});
			try { await second.prompt(confirmation).catch(() => undefined); }
			finally { await off(); }
			assert.equal(revoked, 1);
			assert.equal(saves.length, 1);
			assert.equal(saves[0]?.lifetime.aborted, true);
			assert.deepEqual(await readdir(join(process.cwd(), id)), []);
			const after = await current.session.readEvents();
			assert.equal(after.some(row => row.type === "deliverables/presented"), false);
			assert.equal(after.some(row => row.type === "tool/result" && row.data.meta &&
				typeof row.data.meta === "object" && "operation" in row.data.meta && row.data.meta.operation === "create"), false);
			await second.close();
			await host.close();
			console.log("owned-writer-provider=verified");
			return;
		}
		stage = "explicit-save";
		const saving = second.prompt(confirmation);
		await assert.rejects(second.prompt(confirmation), /unavailable/);
		if (scenario === nativeRevoked && carrier) {
			await carrier.reached;
			owner.abort();
			carrier.continue();
			await assert.rejects(saving);
			assert.deepEqual(await readdir(join(process.cwd(), id)), []);
			assert.equal((await current.session.readEvents()).some(row => row.type === "deliverables/presented"), false);
			assert.equal(await host.readMarkdownOutput({ sessionId: id, inputId, replyId, view: "managed-dsh" }), undefined);
			await host.close();
			assert.deepEqual(carrier.counts(), { opens: 1, creates: 1, reads: 0, closed: 0, courseClosed: 1 });
			console.log("owned-writer-provider=verified");
			return;
		}
		assert.equal(await saving, plan[2]);
		assert.equal(saves.length, 1);
		const final = second.result("").steps.at(-1)?.response.id;
		const observed = saves[0];
		assert.ok(final && observed && observed.claimedTurn());
		const lookup = { sessionId: id, inputId, replyId: final, view: "managed-dsh" as const };
		if (carrier) {
			stage = "held-native-receipt";
			const receipt = await host.readMarkdownOutput(lookup);
			assert.equal(receipt?.view, "managed-dsh");
			assert.equal(receipt.name, basename);
			const requested = { ...lookup, outputId: receipt.id };
			assert.equal(await host.readMarkdownOutput({ ...requested, outputId: "0".repeat(64) }), undefined);
			assert.equal(await host.readMarkdownOutput({ ...requested, replyId: "older" }), undefined);
			assert.equal(await host.readMarkdownOutput({ ...requested, sessionId: other }), undefined);
			assert.equal(await host.readMarkdownOutput({ ...requested, view: undefined }), undefined);
			assert.equal(carrier.counts().reads, 0);
			assert.deepEqual(await host.readMarkdownOutput(requested), {
				id: receipt.id, name: basename, size: Buffer.byteLength(note), text: note, view: "managed-dsh-native",
			});
			assert.equal(await readFile(join(process.cwd(), id, basename), "utf8"), note);
			const read = host.readMarkdownOutput(requested);
			await carrier.reached;
			assert.equal(await host.readMarkdownOutput(requested), undefined, "concurrent read cannot make a second native call");
			owner.abort();
			assert.equal(await read, undefined, "revoke pending read independently of late native completion");
			carrier.continue();
			await host.close();
			assert.equal(await host.readMarkdownOutput(requested), undefined);
			assert.deepEqual(carrier.counts(), { opens: 1, creates: 1, reads: 2, closed: 1, courseClosed: 1 });
			console.log("owned-writer-provider=verified");
			return;
		}
		const lifetime = AbortSignal.any([observed.lifetime]);
		const request = new AbortController();
		stage = "teacher-cut";
		const [cut, duplicate] = await Promise.all([
			observed.certify(lookup, lifetime, request.signal), observed.certify(lookup, lifetime, request.signal),
		]);
		assert.equal(duplicate, undefined);
		assert.ok(cut && cut.isCurrent() && cut.through === current.session.seq);
		assert.equal(cut.citation.turn, observed.claimedTurn());
		assert.equal(cut.citation.sha256, createHash("sha256").update(note).digest("hex"));
		assert.equal(await readFile(join(process.cwd(), id, basename), "utf8"), note);
		assert.equal(await host.readMarkdownOutput(lookup), undefined, "no saved-text fallback for a native owner");
		assert.equal(await observed.certify(lookup, lifetime, request.signal), undefined);
		await assert.rejects(second.prompt(confirmation), /Invalid classroom note/);
		const rows = await current.session.readEvents();
		for (const name of ["write", "present"]) {
			assert.equal(rows.filter(row => row.type === "tool/call" && row.data.name === name).length, 1);
		}
		assert.equal(rows.filter(row => String(row.type) === "llm/retry-started").length, 1);
		assert.equal(rows.filter(row => row.type === "deliverables/presented").length, 1);
		stage = "close-teacher";
		await second.close();
		assert.equal(lifetime.aborted, true);
		assert.equal(cut.isCurrent(), false);
		await assert.rejects(host.openLesson(teach, true), /Private lesson is unavailable/);
		assert.equal(provider.permits(ctx, id, false), false);
		const cold = await ctx.sessionQuery.readSession(id);
		assert.deepEqual(cold.events, rows);
		await host.close();
		console.log("owned-writer-provider=verified");
	} catch {
		console.error("owned-writer-provider=blocked:" + stage);
		await host?.close().catch(() => undefined);
		process.exitCode = 1;
	}
}

async function refuseExisting() {
	const filename = process.argv[3], dshRoot = process.argv[4];
	assert.ok(filename && dshRoot && await realpath(filename) === filename);
	const provider = await import(pathToFileURL(filename).href) as typeof Provider;
	await assert.rejects(provider.prepareOwnedJsonlWriterProvider(Object.freeze({
		dshRoot, lifetime: new AbortController().signal, isCurrent: () => true,
	})), { message: "The private DSH journal writer is unavailable." });
	console.log("owned-writer-existing=preserved");
}

if (process.argv[2] === mode) void isolated();
else if (process.argv[2] && [transition, interveningWriter, failedDiagnosis, failedTeacher, changedModel, lostProfile, lostDuringSave, changedDuringSave,
	nativeTransition, nativeRevoked].includes(process.argv[2])) {
	void teachingTransition(process.argv[2]);
}
else if (process.argv[2] === refuseMode) await refuseExisting();
else {
	for (const [scenario, name, script] of [
		[mode, "ordinary ESM private writer composes one stock DSH turn without a default mount", plan],
		[interveningWriter, "a different same-course writer invalidates the handoff even without an append", teachingPlan.slice(0, 2)],
		[failedDiagnosis, "a failed diagnostic cannot authorize a teacher", teachingPlan.slice(0, 2)],
		[failedTeacher, "a rejected teacher opening consumes the one-time handoff", teachingPlan.slice(0, 2)],
		[changedModel, "the teacher cannot replace the selected diagnostic model", teachingPlan.slice(0, 2)],
		[lostProfile, "profile revocation between phases denies the outstanding handoff", teachingPlan.slice(0, 2)],
		[lostDuringSave, "owner abort before the write prevents creation, not just the receipt", teachingPlan.slice(0, 5)],
		[changedDuringSave, "a stale owner at write time cannot create a note even without an abort signal", teachingPlan.slice(0, 5)],
		[transition, "protected classroom transfers only its diagnostic to a new teacher writer and certifies one explicit save", teachingPlan],
		[nativeTransition, "held course hands off the diagnostic once and reads only the original certified note", teachingPlan],
		[nativeRevoked, "held course cancellation quiesces an in-progress publication before its create", teachingPlan.slice(0, 5)],
	] as const) test(name + " (Linux synthetic)", {
		skip: process.platform !== "linux", timeout: 70_000,
	}, async t => {
		const { home, env, requests } = await tutorFixture(t, i => script[i - 1]);
		const profile = await realpath(home);
		const dshRoot = join(profile, "dsh");
		const workspace = join(dshRoot, "workspace");
		const dshHome = join(dshRoot, "home");
		await mkdir(workspace, { recursive: true });
		await mkdir(dshHome);
		const filename = await copyRuntime(profile);
		const approved = (await readFile(join(profile, "cordis.patch.yml"), "utf8")).trimEnd();
		const patch = ["session-persistence-jsonl", "session-log-deepseek", "session-telemetry-otel", "llm-deepseek",
			"llm-deepseek-account", "upstream-skills", "agent-instructions", "skill-filesystem", "tool-skill"]
			.map(id => "- id: " + id + "\n  disabled: true\n").join("");
		await writeFile(join(dshHome, "cordis.patch.yml"), approved + "\n" + patch +
			"- id: web-runtime\n  config:\n    openBrowser: false\n    printUrl: false\n" +
			"- insert:\n    - id: isolated-owned-jsonl\n      name: " + JSON.stringify(pathToFileURL(filename).href) + "\n");
		try {
			const { stdout } = await promisify(execFile)(process.execPath, [import.meta.filename, scenario, filename, dshRoot], {
				cwd: workspace, env: { ...env, DSH_HOME: dshHome, LH_DSH_DEBUG: undefined, NODE_DISABLE_COMPILE_CACHE: "1" },
				timeout: 62_000, signal: t.signal,
			});
			assert.ok(stdout.split("\n").includes("owned-writer-provider=verified"));
		} catch (error) {
			const stderr = (error as { stderr?: string }).stderr ?? "";
			assert.fail("Private writer fixture stopped at " + (/owned-writer-provider=blocked:([a-z-]+)/u.exec(stderr)?.[1] ?? "isolated-child"));
		}
		assert.equal(requests.length, script.length, "no additional model requests");
		if (scenario === transition) {
			assert.deepEqual(requests[5]?.messages, requests[6]?.messages, "the native retry repeats only the pending step");
			assert.deepEqual(requests[5]?.tools, requests[6]?.tools);
		}
	});

	test("the first-proof provider refuses pre-existing product history without reading or modifying it (Linux synthetic)", {
		skip: process.platform !== "linux", timeout: 20_000,
	}, async t => {
		const { home, env, requests } = await tutorFixture(t, () => undefined);
		const profile = await realpath(home);
		const dshRoot = join(profile, "dsh");
		const workspace = join(dshRoot, "workspace");
		const dshHome = join(dshRoot, "home");
		const journals = join(dshHome, "sessions");
		await mkdir(workspace, { recursive: true });
		await mkdir(journals, { recursive: true });
		const existing = join(journals, "synthetic-pre-existing");
		const content = Buffer.from("untouched isolated fixture, not an imported provider history\n");
		await writeFile(existing, content, { flag: "wx" });
		const filename = await copyRuntime(profile);
		const { stdout } = await promisify(execFile)(process.execPath, [import.meta.filename, refuseMode, filename, dshRoot], {
			cwd: workspace, env: { ...env, DSH_HOME: dshHome, LH_DSH_DEBUG: undefined, NODE_DISABLE_COMPILE_CACHE: "1" },
			timeout: 15_000, signal: t.signal,
		});
		assert.ok(stdout.split("\n").includes("owned-writer-existing=preserved"));
		assert.deepEqual(await readdir(journals), ["synthetic-pre-existing"]);
		assert.deepEqual(await readFile(existing), content);
		assert.equal(requests.length, 0);
	});
}
