// Private, in-process composition only. The Windows product worker supplies
// its retained native owner. Neither IPC nor a model can supply a handle.
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-tool-present/types";
import type { ToolDefinition, ToolExecution } from "@deepseek-ai/dsh-tools";
import type { DshMarkdownLookup } from "../../src/core/contracts/dsh-classroom.ts";
import type { HeldCourseMarkdown, NativeCourseWorkspace, NativeLessonFiles, NativeLessonNotes,
	NativeLessonProfile, OwnedJsonlWriterTurn } from "./lesson-writer.ts";
import { readCertifiedNativeMarkdown, type NativeMarkdownCitation } from "./markdown-artifact.ts";
import { createOwnedNativeNoteLifecycle } from "./native-note-lifecycle.ts";

const COURSE = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const NOTE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/u;
const DEVICE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])\.md$/iu;
const MAX_BYTES = 32 * 1024;
const refused = () => new Error("The private native course note is unavailable.");
type Execution = Readonly<ToolExecution>;

async function stopHeld(value: { stop(): Promise<boolean> } | undefined) {
	try { return !value || await value.stop() === true; } catch { return false; }
}

function data(value: unknown) {
	return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
		? value as Record<string, unknown> : undefined;
}

function noteBytes(content: unknown, max: number) {
	if (typeof content !== "string" || content.length > max || content.includes("\0")) return;
	const bytes = Buffer.from(content, "utf8");
	return bytes.length <= max && bytes.toString("utf8") === content ? bytes : undefined;
}

type Save = {
	inputId: string; writer: OwnedJsonlWriterTurn;
	lifecycle?: NonNullable<ReturnType<typeof createOwnedNativeNoteLifecycle>>;
	pending?: Promise<boolean>;
	file?: HeldCourseMarkdown;
	write?: Execution["token"]; committed: boolean;
	presentation?: { token: Execution["token"]; description?: string }; presented: boolean;
	citation?: NativeMarkdownCitation;
};

function lessonNotes(
	course: NativeCourseWorkspace, owner: AbortSignal, profileCurrent: () => boolean, teacher: boolean,
): NativeLessonNotes {
	const scope = new AbortController();
	const lifetime = AbortSignal.any([scope.signal, owner, course.lifetime]);
	let agent: Agent | undefined, save: Save | undefined, spent = false, reading = false;
	let stopping: Promise<boolean> | undefined;
	const lost = () => { void stop(); };
	lifetime.addEventListener("abort", lost, { once: true });

	function stop() {
		if (!stopping) {
			const current = save;
			save = undefined;
			lifetime.removeEventListener("abort", lost);
			stopping = Promise.resolve().then(async () => {
				const [stopped, quiescent] = await Promise.all([
					current?.lifecycle?.stop() ?? true, current?.pending ?? true,
				]);
				return stopped && quiescent;
			}).catch(() => false);
			scope.abort();
		}
		return stopping;
	}

	function isCurrent() {
		try {
			if (!lifetime.aborted && profileCurrent() && course.isCurrent() && !lifetime.aborted) return true;
		} catch { /* No errors or paths cross the owner boundary. */ }
		void stop();
		return false;
	}

	function current(state: Save) {
		return save === state && !state.writer.lifetime.aborted && isCurrent() && save === state;
	}

	function install(ctx: Context, bound: Agent, authorize: (exec: Execution) => boolean) {
		if (agent || !isCurrent() || bound.session.id !== course.sessionId || bound.session.header.cwd !== course.cwd) throw refused();
		agent = bound;
		function live(state: Save, exec: Execution) {
			return agent === bound && !exec.signal.aborted && current(state) && state.writer.canPublish() &&
				authorize(exec) && !exec.signal.aborted && save === state;
		}
		function original(file: HeldCourseMarkdown | undefined) {
			try { return file?.isCurrent() === true; } catch { return false; }
		}

		const write: ToolDefinition = {
			name: "write", description: "Create one new UTF-8 Markdown file for this lesson; do not replace files.",
			parameters: { type: "object", additionalProperties: false, required: ["file_path", "content"],
				properties: { file_path: { type: "string" }, content: { type: "string" } } },
			output: {
				schema: { type: "object", additionalProperties: false, required: ["path"],
					properties: { path: { type: "string" } } },
				render: () => [{ type: "text", text: "Created the lesson note." }],
				presentationMeta: (_args, value) => ({ operation: "create", path: (value as { path: string }).path }),
			},
			async execute(input, exec) {
				const state = save, args = data(input);
				if (!state || state.pending || !live(state, exec) || !args || Object.keys(args).length !== 2 ||
					typeof args.file_path !== "string" || !NOTE.test(args.file_path) || DEVICE.test(args.file_path) ||
					typeof args.content !== "string") throw refused();
				const name = args.file_path, bytes = noteBytes(args.content, MAX_BYTES);
				if (!bytes?.length) throw refused();
				const sequence = state.writer.writeOccurrence(exec.callId, name, args.content);
				const turn = state.writer.claimedTurn();
				if (sequence === undefined || turn === undefined) throw refused();
				const owner = Object.freeze({ sessionId: course.sessionId, inputId: state.inputId, turn,
					owner: AbortSignal.any([state.writer.lifetime, lifetime]),
					isCurrent: () => current(state) && state.writer.claimedTurn() === turn });
				const lifecycle = createOwnedNativeNoteLifecycle(owner);
				const sha256 = createHash("sha256").update(bytes).digest("hex");
				if (!lifecycle || !lifecycle.reserve(Object.freeze({
					token: exec.token, callId: exec.callId, sequence, name, size: bytes.length, sha256,
				}))) {
					await lifecycle?.stop();
					throw refused();
				}
				const drained = Promise.withResolvers<boolean>();
				state.pending = drained.promise;
				state.lifecycle = lifecycle;
				state.write = exec.token;
				let file: HeldCourseMarkdown | undefined, retained = false;
				try {
					const signal = AbortSignal.any([lifecycle.reader.lifetime, exec.signal]);
					if (!live(state, exec) || signal.aborted) throw refused();
					file = await course.createAndHold(Object.freeze({ name, bytes, signal }));
					if (!file || !Object.isFrozen(file) || file.name !== name || file.size !== bytes.byteLength ||
						file.sha256 !== sha256 || !original(file) || signal.aborted || !live(state, exec)) throw refused();
					const held = file;
					retained = lifecycle.retain(Object.freeze({
						owner, token: exec.token, callId: exec.callId, sequence, name, size: bytes.byteLength, sha256,
						identity: held.identity,
						read: (readSignal: AbortSignal) => held.read(readSignal),
						stop: () => held.stop(),
					}));
					if (!retained) throw refused();
					state.file = file;
					return { path: join(course.cwd, name) };
				} catch {
					throw refused();
				} finally { drained.resolve(retained || await stopHeld(file)); }
			},
		};
		const present: ToolDefinition = {
			name: "present", description: "Show the one new, complete Markdown note saved in this lesson turn.",
			parameters: { type: "object", additionalProperties: false, required: ["files"],
				properties: { files: { type: "array", items: { type: "object", additionalProperties: false,
					required: ["path"], properties: { path: { type: "string" }, description: { type: "string" } } } } } },
			output: { schema: { type: "object", additionalProperties: false },
				render: () => [{ type: "text", text: "Presented the lesson note." }] },
			async execute(input, exec) {
				const state = save, args = data(input);
				const item = args && Array.isArray(args.files) && args.files.length === 1 ? data(args.files[0]) : undefined;
				if (!state || !state.file || !state.committed || state.presentation || !live(state, exec) ||
					!args || Object.keys(args).length !== 1 || !item || item.path !== state.file.name ||
					Object.keys(item).some(k => k !== "path" && k !== "description") ||
					(Object.hasOwn(item, "description") && !noteBytes(item.description, 256)) ||
					!original(state.file) || !live(state, exec)) throw refused();
				state.presentation = { token: exec.token, ...(typeof item.description === "string" ? { description: item.description } : {}) };
				return {};
			},
		};
		ctx.tools.register(write);
		ctx.tools.register(present);
		ctx.on("tools/result", (exec, result) => {
			const state = save;
			if (!state?.file || result.isError || !live(state, exec) || !original(state.file) || !live(state, exec)) return;
			const path = join(course.cwd, state.file.name);
			if (exec.name === "write" && state.write === exec.token && data(result.value)?.path === path &&
				data(result.meta)?.operation === "create" && data(result.meta)?.path === path) state.committed = true;
			const declaration = state.presentation;
			const turn = state.writer.claimedTurn();
			if (exec.name !== "present" || !state.committed || !declaration || declaration.token !== exec.token ||
				state.presented || turn === undefined) return;
			state.presented = true;
			bound.session.append("deliverables/presented", { turn, callId: exec.callId, files: [
				{ path, ...(declaration.description === undefined ? {} : { description: declaration.description }) },
			] });
		});
	}

	return Object.freeze({
		path: course.cwd,
		isCurrent,
		install,
		begin(inputId, writer) {
			if (!teacher || !agent || spent || !inputId || inputId.length > 256 ||
				writer.lifetime.aborted || !writer.canPublish() || !isCurrent()) return false;
			spent = true;
			save = { inputId, writer, committed: false, presented: false };
			return true;
		},
		async settle(lookup) {
			const state = save, lifecycle = state?.lifecycle;
			if (!state || !lifecycle || state.citation || !state.presented || !current(state) ||
				lookup.sessionId !== course.sessionId || lookup.inputId !== state.inputId ||
				lookup.view !== "managed-dsh" || lookup.outputId !== undefined) return false;
			const proof = await state.writer.certify(lookup, lifecycle.reader.lifetime, lifetime);
			if (!proof || !current(state) || !lifecycle.certify(proof) || !current(state)) return false;
			state.citation = proof.citation;
			return true;
		},
		async output(lookup) {
			const state = save, cited = state?.citation, lifecycle = state?.lifecycle, file = state?.file;
			if (!state || !cited || !lifecycle || !file || lookup.view !== "managed-dsh" ||
				lookup.sessionId !== cited.sessionId || lookup.inputId !== cited.inputId || lookup.replyId !== cited.replyId ||
				(lookup.outputId !== undefined && lookup.outputId !== cited.id) || !current(state)) return;
			try {
				if (!file.isCurrent() || !current(state)) { void stop(); return; }
				if (lookup.outputId === undefined) {
					if (lifecycle.reader.currentWrite(cited)) return { id: cited.id, name: cited.name, view: "managed-dsh" as const };
					return;
				}
				if (reading) return;
				reading = true;
				try {
					const verified = await readCertifiedNativeMarkdown(cited, lookup, lifecycle.reader, lifetime);
					if (verified && current(state) && file.isCurrent() && current(state)) return verified;
					void stop();
				} finally { reading = false; }
			} catch { void stop(); }
		},
		stop,
	} satisfies NativeLessonNotes);
}

/** A single course holder survives the diagnostic writer only. If owner
 * proof or its exact course disappears, there is no POSIX or snapshot retry. */
export function createPrivateNativeLessonFiles(profile: NativeLessonProfile): NativeLessonFiles {
	if (!Object.isFrozen(profile) || !isAbsolute(profile.dshRoot) || resolve(profile.dshRoot) !== profile.dshRoot ||
		typeof profile.createCourse !== "function") throw refused();
	const scope = new AbortController();
	const lifetime = AbortSignal.any([profile.lifetime, scope.signal]);
	let course: NativeCourseWorkspace | undefined;
	let lane: NativeLessonNotes | undefined;
	let phase: "initial" | "opening" | "diagnosis" | "teacher" = "initial";
	let opening: Promise<boolean> | undefined, stopping: Promise<boolean> | undefined;
	const lost = () => { void stop(); };
	lifetime.addEventListener("abort", lost, { once: true });

	function stop() {
		if (!stopping) {
			lifetime.removeEventListener("abort", lost);
			stopping = Promise.resolve().then(async () => {
				const opened = await opening;
				const settled = await lane?.stop();
				const closed = await stopHeld(course);
				return opened !== false && settled !== false && closed;
			}).catch(() => false);
			scope.abort();
		}
		return stopping;
	}

	function profileCurrent() {
		try { if (!lifetime.aborted && profile.isCurrent() && !lifetime.aborted) return true; }
		catch { /* Revocation and malformed native receipts both fail closed. */ }
		void stop();
		return false;
	}

	return Object.freeze({
		profile,
		async prepare(id, resume) {
			if (!COURSE.test(id) || !profileCurrent()) throw refused();
			const cwd = join(profile.dshRoot, "workspace", id);
			if (!resume && phase === "initial") {
				phase = "opening";
				const drained = Promise.withResolvers<boolean>();
				opening = drained.promise;
				try {
					course = await profile.createCourse(id, lifetime);
					drained.resolve(true);
				} catch {
					drained.resolve(false);
					void stop();
					throw refused();
				}
				if (!course || !Object.isFrozen(course) || course.sessionId !== id || course.cwd !== cwd ||
					course.lifetime.aborted || typeof course.createAndHold !== "function" ||
					!course.isCurrent() || !profileCurrent()) { void stop(); throw refused(); }
				phase = "diagnosis";
				return lane = lessonNotes(course, lifetime, profileCurrent, false);
			}
			if (resume && phase === "diagnosis" && course?.sessionId === id && course.cwd === cwd) {
				phase = "teacher"; // Consume before awaiting old lane cleanup.
				if (await lane?.stop() !== true || course.lifetime.aborted || !course.isCurrent() || !profileCurrent()) {
					void stop();
					throw refused();
				}
				return lane = lessonNotes(course, lifetime, profileCurrent, true);
			}
			throw refused();
		},
		stop,
	} satisfies NativeLessonFiles);
}
