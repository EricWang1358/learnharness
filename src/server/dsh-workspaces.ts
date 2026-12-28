import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { chooseLane, isAccess, isDshMode, isWorkspacePart, type AccessLevel, type CoursePrefs, type Flavor, type LearningSpace } from "../core/dsh-workspace.ts";

export const classroomDesktop = () => process.env.LH_DSH_DESKTOP_PROVIDERS === "1" && process.env.LH_DESKTOP_SERVER === "1"
	&& process.env.LH_WINDOWS_PRIVATE_DSH_BETA !== "1";

export class CourseError extends Error {
	constructor(message: string, readonly status = 400) { super(message); }
}
export function requireCourse(value: unknown, message: string, status?: number): asserts value {
	if (!value) throw new CourseError(message, status);
}
export const hashText = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
export const validId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,160}$/u.test(id)
	&& !Object.hasOwn(Object.prototype, id);

/** Host-only binding. The client API does not need the private library key. */
export type CourseEntry = CoursePrefs & { syncId?: string; syncDirectory?: string };
export interface SpaceIndex {
	version: 1;
	active?: string;
	spaces: LearningSpace[];
	flavor: Flavor;
	courses: Record<string, CourseEntry>;
	/** Removed source sessions retain their library binding but cannot publish local retries. */
	retiredRetests?: Record<string, string>;
	/** Only explicit title edits made while the course was busy are retried. */
	pendingTitles?: Record<string, string>;
	/** Write-ahead record for a directory rename and its task references. */
	moving?: Record<string, { space: string; output: string; from: string; to: string; identity: string }>;
}

/** Global course navigation is local to this installation. A navigation
 * entry never grants write access or requires opening a disconnected drive. */
export function initialIndex(): SpaceIndex {
	return { version: 1, spaces: [], flavor: { mode: "learn", autoNotes: false }, courses: {} };
}

export function relativeName(value: unknown, empty = false): string {
	requireCourse(typeof value === "string" && value.length < 1400, "路径无效。");
	if (!value && empty) return "";
	const pieces = value.replaceAll("\\", "/").split("/");
	requireCourse(pieces.every(isWorkspacePart), "请选择工作区内有效的相对路径。");
	return pieces.join("/");
}

export function folderTitle(value: string) {
	const cleaned = Array.from(value.replace(/[<>:"/\\|?*\x00-\x1f]/gu, " ").replace(/\s+/gu, " ").trim())
		.slice(0, 64).join("").replace(/[ .]+$/gu, "");
	try { return relativeName(cleaned); } catch { return "未命名课程"; }
}

const samePath = (a: string, b: string) => path.relative(a, b) === "";

export function checkedRoot(root: string) {
	requireCourse(path.isAbsolute(root) && !root.startsWith("\\\\") && !samePath(root, path.parse(root).root),
		"请选择具体的本地文件夹，不能用磁盘根目录。");
	const resolved = fs.realpathSync.native(root);
	requireCourse(samePath(resolved, root) && fs.lstatSync(root).isDirectory(), "工作区已移动或不可用，请检查原目录。", 409);
	return resolved;
}

/** Validate every existing component, including junctions on Windows.
 * Never follow user-supplied links through a previously trusted workspace. */
export function resolveMember(space: LearningSpace, input: string, options: { createParents?: boolean; directory?: boolean; internal?: boolean } = {}) {
	const base = checkedRoot(space.root);
	const name = relativeName(input, !!options.directory);
	const parts = [...(options.internal ? [".DSHLearn"] : []), ...name.split("/").filter(Boolean)];
	let result = base;
	for (const [i, piece] of parts.entries()) {
		const directory = i < parts.length - 1 || options.directory;
		result = path.join(/* turbopackIgnore: true */ result, piece);
		let stat = fs.lstatSync(result, { throwIfNoEntry: false });
		if (!stat && directory && options.createParents) {
			fs.mkdirSync(result, { mode: 0o700 });
			stat = fs.lstatSync(result);
		}
		if (!stat) continue;
		requireCourse(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
			&& samePath(fs.realpathSync.native(result), result), "路径包含链接或不是普通文件，已停止访问。", 403);
	}
	return result;
}

export function spaceById(index: SpaceIndex, id?: string) {
	const space = index.spaces.find(s => s.id === id);
	requireCourse(space, "请先为这节课指定工作区。", 409);
	return space;
}
export function spaceForCourse(index: SpaceIndex, id: string) {
	requireCourse(validId(id), "课程编号无效。");
	return spaceById(index, index.courses[id]?.spaceId);
}

/** Reserve names across both the course registry and the physical folder.
 * A regular file or an inaccessible link with the desired name also counts. */
export function availableCourseFolder(index: SpaceIndex, space: LearningSpace, title: string, current?: string) {
	const name = folderTitle(title);
	const occupied = new Set(Object.entries(index.courses)
		.filter(([id, c]) => id !== current && c.spaceId === space.id).map(([, c]) => c.folder?.toLowerCase()));
	const root = resolveMember(space, space.output, { directory: true });
	if (fs.existsSync(root)) for (const entry of fs.readdirSync(root)) {
		if (!current || entry !== index.courses[current]?.folder) occupied.add(entry.toLowerCase());
	}
	for (const move of Object.values(index.moving ?? {})) if (move.space === space.id) occupied.add(move.to.toLowerCase());
	let next = name;
	for (let i = 2; occupied.has(next.toLowerCase()); i++) next = name + " (" + i + ")";
	return next;
}

export class CourseDirectory {
	private readonly location: string;
	readonly folder: string;
	constructor(data: string, readonly syncRoot?: string) {
		this.folder = path.join(/* turbopackIgnore: true */ data, "dsh-learn");
		this.location = path.join(/* turbopackIgnore: true */ this.folder, "courses.json");
	}
	read(): SpaceIndex {
		if (!fs.existsSync(this.location)) return initialIndex();
		const index: SpaceIndex = JSON.parse(fs.readFileSync(this.location, "utf8"));
		requireCourse(index?.version === 1 && Array.isArray(index.spaces) && index.courses && index.flavor
			&& isDshMode(index.flavor.mode), "无法读取工作区索引，原文件已保留。", 500);
		return index;
	}
	edit<T>(fn: (index: SpaceIndex) => T): T {
		const index = this.read();
		const value = fn(index);
		fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
		writeFileAtomicSync(this.location, JSON.stringify(index, null, 2), { mode: 0o600 });
		return value;
	}
	register(selected: string): LearningSpace {
		const root = checkedRoot(selected);
		return this.edit(index => {
			let space = index.spaces.find(s => samePath(s.root, root));
			if (!space) {
				space = { id: randomUUID(), root, name: path.basename(root), output: "DSHLearn" };
				index.spaces.push(space);
			}
			index.active = space.id;
			return space;
		});
	}
	birth(id: string, permission: AccessLevel, parentId?: string, draft?: { mode?: CoursePrefs["mode"]; space?: string | null; retestBatch?: CoursePrefs["retestBatch"] }) {
		requireCourse(validId(id) && isAccess(permission), "课程设置无效。");
		return this.edit(index => {
			if (index.courses[id]) return index.courses[id]!;
			const parent = parentId && validId(parentId) ? index.courses[parentId] : undefined;
			const selected = draft?.space === undefined ? index.active : draft.space === null ? undefined : spaceById(index, draft.space).id;
			return index.courses[id] = {
				spaceId: parent ? parent.spaceId : selected, mode: parent?.mode ?? draft?.mode ?? index.flavor.mode,
				permission: parent?.permission ?? permission, notes: parent?.notes ?? index.flavor.autoNotes,
				...(draft?.retestBatch && { retestBatch: draft.retestBatch }),
			};
		});
	}
	bind(ids: string[], target: string, permission: AccessLevel) {
		requireCourse(ids.length > 0 && ids.every(validId) && isAccess(permission), "请先选择课程。");
		this.edit(index => {
			const space = spaceById(index, target);
			for (const id of ids) {
				const course = index.courses[id] ??= { mode: index.flavor.mode, permission, notes: index.flavor.autoNotes };
				requireCourse(!course.spaceId || course.spaceId === space.id, "课程已绑定其他工作区。", 409);
				course.spaceId = space.id;
			}
			index.active = space.id;
		});
	}
	/** Consume a one-shot override only after the session was opened successfully. */
	prepareRoute(id: string, prefs: CoursePrefs, input: string | undefined, inClass: boolean) {
		requireCourse(validId(id), "课程编号无效。");
		const mode = input === undefined
			? prefs.mode === "smart" ? prefs.lastLane ?? "learn" : prefs.mode
			: chooseLane(prefs, input, inClass);
		return { mode, commit: () => {
			const current = this.read().courses[id];
			requireCourse(current && current.mode === prefs.mode && current.spaceId === prefs.spaceId &&
				current.permission === prefs.permission && current.nextLane === prefs.nextLane &&
				current.lastLane === prefs.lastLane && current.lastAssistant === prefs.lastAssistant,
				"课程设置已改变，请重新发送。", 409);
			if (input === undefined) return;
			this.edit(index => {
				const course = index.courses[id]!;
				course.lastLane = mode;
				delete course.lastAssistant;
				delete course.nextLane;
			});
		} };
	}
	/** A task never implicitly relocates an existing output. */
	output(id: string, title: string) {
		return this.edit(index => {
			const space = spaceForCourse(index, id);
			const course = index.courses[id]!;
			requireCourse(!index.moving?.[id], "笔记目录尚未同步完成，请先在设置中复核。", 409);
			course.folder ??= availableCourseFolder(index, space, title);
			return { space, course, directory: space.output + "/" + course.folder };
		});
	}
}
export const courses = new CourseDirectory(PATHS.data);
