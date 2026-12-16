import { createRequire } from "node:module";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HeldCourseMarkdown, NativeCourseWorkspace, NativeLessonProfile } from "./lesson-writer.ts";

const refused = () => new Error("The Windows classroom owner is unavailable.");
type NativeApi = {
	(op: "start" | "live" | "settings" | "stop"): boolean;
	(op: "course", id: string): boolean;
	(op: "publish", name: string, bytes: Buffer): { volume: string; fileId: string; sha256: string; size: number } | false;
	(op: "read"): Buffer | false;
};

/** The worker alone can load this binding. The native module independently
 * admits the packaged process family, Known Folder, marker and live lock.
 * No call can accept a directory, file to open, or external handle. */
export function openWindowsLessonOwner() {
	const modulePath = join(import.meta.dirname, "lesson-owner.node");
	const file = lstatSync(modulePath);
	const dshRoot = dirname(process.cwd());
	if (process.platform !== "win32" || process.arch !== "x64" || !process.connected ||
		!file.isFile() || file.nlink !== 1 || realpathSync.native(modulePath) !== modulePath ||
		process.cwd() !== join(dshRoot, "workspace") || process.env.DSH_HOME !== join(dshRoot, "home")) throw refused();
	const call = createRequire(import.meta.url)(modulePath) as NativeApi;
	if (typeof call !== "function" || call("start") !== true) throw refused();
	const owner = new AbortController();
	const lifetime = owner.signal;
	let stopped: boolean | undefined;
	function current() {
		return !lifetime.aborted && process.connected && call("live") === true;
	}
	function close() {
		owner.abort();
		return stopped ??= call("stop") === true;
	}
	const profile: NativeLessonProfile = Object.freeze({
		dshRoot, lifetime, isCurrent: current,
		async createCourse(sessionId: string, signal: AbortSignal) {
			if (signal.aborted || !current() || call("course", sessionId) !== true) return;
			const course = new AbortController();
			const active = AbortSignal.any([lifetime, signal, course.signal]);
			const isCurrent = () => !active.aborted && current();
			let spent = false;
			return Object.freeze({
				sessionId, cwd: join(dshRoot, "workspace", sessionId), lifetime: active, isCurrent,
				async createAndHold({ name, bytes, signal: grant }) {
					if (!isCurrent() || grant.aborted || spent || bytes.length < 1 || bytes.length > 32 * 1024) return;
					spent = true;
					const receipt = call("publish", name, Buffer.from(bytes));
					if (!receipt || !isCurrent() || grant.aborted) return;
					const { volume, fileId, size, sha256 } = receipt;
					const identity = Object.freeze({ volume, fileId });
					let held = true;
					return Object.freeze({
						name, size, sha256, identity, isCurrent: () => held && isCurrent(),
						async read(request: AbortSignal) {
							if (!held || request.aborted || !isCurrent()) return;
							const contents = call("read");
							if (Buffer.isBuffer(contents) && held && !request.aborted && isCurrent()) {
								return Object.freeze({ identity, bytes: contents });
							}
						},
						async stop() { held = false; return close(); },
					} satisfies HeldCourseMarkdown);
				},
				async stop() { course.abort(); return close(); },
			} satisfies NativeCourseWorkspace);
		},
	});
	return Object.freeze({
		profile, close,
		settingsCurrent: () => current() && call("settings") === true && current(),
	});
}
