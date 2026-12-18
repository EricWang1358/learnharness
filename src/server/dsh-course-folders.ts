import fs from "node:fs";
import path from "node:path";
import type { FolderChange, FolderPreview, LearningSpace } from "../core/dsh-workspace.ts";
import { emit } from "../core/events.ts";
import { workspaceFile } from "./dsh-files.ts";
import { managedSection } from "./dsh-task-context.ts";
import { availableCourseFolder, CourseError, folderTitle, hashText, relativeName, requireCourse, resolveMember,
	spaceById, spaceForCourse, validId, type CourseDirectory, type SpaceIndex } from "./dsh-workspaces.ts";

type Output = { spaceId: string; directory: string; file?: string; status: string; kind: string; digest?: string };
type Dependencies = {
	courses: CourseDirectory;
	title: (id: string) => string | undefined;
	busy: (id: string) => boolean;
	outputs: (id: string) => Output[];
	relocate: (space: LearningSpace, change: FolderChange) => void;
};

function identity(location: string) {
	const stat = fs.lstatSync(location, { bigint: true, throwIfNoEntry: false });
	return stat?.isDirectory() && !stat.isSymbolicLink() && stat.ino !== 0n ? String(stat.dev) + ":" + stat.ino : undefined;
}
function child(space: LearningSpace, folder: string) {
	requireCourse(relativeName(folder) === folder && !folder.includes("/"), "笔记目录名称无效。");
	return resolveMember(space, space.output + "/" + folder, { directory: true });
}

/** A title change moves a verified course directory as one unit. It never
 * copies/deletes files or interprets a sidebar folder as a filesystem path. */
export class CourseFolderSync {
	private readonly waiting = new Set<string>();
	constructor(private readonly deps: Dependencies) {}

	/** Run after loading task journals, before allowing new writes. Existing
	 * mismatches without an explicit rename request are preview-only. */
	resume() {
		let index: SpaceIndex;
		try { index = this.deps.courses.read(); }
		catch { return; } // Do not prevent startup or replace an unreadable index.
		for (const id of Object.keys(index.moving ?? {})) {
			try { this.recover(id); } catch { /* An ambiguous move blocks new writes until reviewed. */ }
		}
		for (const id of Object.keys(index.pendingTitles ?? {})) {
			this.waiting.add(id);
			this.settled(id);
		}
	}
	renamed(id: string) {
		if (!validId(id)) return;
		const prefs = this.deps.courses.read().courses[id];
		if (!prefs?.spaceId || !prefs.folder || prefs.permission === "read-only") return;
		if (this.deps.busy(id)) {
			this.deps.courses.edit(index => { (index.pendingTitles ??= {})[id] = prefs.folder!; });
			this.waiting.add(id);
			return;
		}
		this.automatic(id);
	}
	settled(id: string) {
		if (!this.waiting.has(id) || this.deps.busy(id)) return;
		this.waiting.delete(id);
		this.automatic(id);
	}
	private automatic(id: string) {
		let expected: string | undefined;
		try {
			const index = this.deps.courses.read();
			expected = index.pendingTitles?.[id];
			if (expected && expected !== index.courses[id]?.folder) return;
			const plan = this.plan(index, id);
			if (plan?.revision) this.apply(id, plan.revision);
		} catch { /* The lesson title was saved independently. Offer another preview in Settings. */ }
		finally {
			if (expected) try {
				this.deps.courses.edit(i => { if (i.pendingTitles?.[id] === expected) delete i.pendingTitles?.[id]; });
			} catch { /* Keep a pending entry for recovery if the index is temporarily unavailable. */ }
		}
	}
	preview(space: string): FolderPreview[] {
		const index = this.deps.courses.read();
		spaceById(index, space);
		const rows: FolderPreview[] = [];
		for (const [id, prefs] of Object.entries(index.courses)) {
			if (prefs.spaceId !== space || !prefs.folder) continue;
			const plan = this.plan(index, id);
			if (plan) rows.push({ course: id, from: plan.from, to: plan.to, revision: plan.revision, blocked: plan.blocked });
		}
		return rows;
	}
	private plan(index: SpaceIndex, id: string) {
		const space = spaceForCourse(index, id);
		const prefs = index.courses[id]!;
		const old = prefs.folder;
		const title = this.deps.title(id);
		if (!old || !title) return;
		const from = space.output + "/" + old;
		let name = folderTitle(title);
		let to = space.output + "/" + name;
		const blocked = (reason: string) => ({ from, to, blocked: reason, revision: undefined, identity: undefined, name });
		try {
			if (index.moving?.[id]) return blocked("上次目录同步未完成，请检查原目录。");
			if (old === name) return;
			name = availableCourseFolder(index, space, title, id);
			if (old === name) return;
			to = space.output + "/" + name;
			if (prefs.permission === "read-only") return blocked("本课为仅查看，文件保持不变。");
			if (this.deps.busy(id)) return blocked("课程或助教任务尚未结束。");
			const source = child(space, old);
			const key = identity(source);
			if (!key) return blocked("找不到原笔记目录。");
			if (Object.entries(index.courses).some(([other, p]) => other !== id && p.spaceId === space.id &&
				p.folder?.toLowerCase() === old.toLowerCase())) return blocked("多个课程共用此目录，未移动。");
			// Require an actual app-authored file. A registry entry alone may
			// refer to a missing, replaced or previously reconfigured directory.
			const found = this.deps.outputs(id).some(t => {
				if (t.spaceId !== space.id || t.status !== "completed" || t.kind === "work" ||
					t.directory !== from || !t.file?.startsWith(from + "/")) return false;
				const disk = workspaceFile(space, t.file);
				return disk.exists && (t.digest === disk.revision || (t.kind === "notes" && !!managedSection(disk.text)));
			});
			if (!found) return blocked("无法核实原目录中的笔记或讲义，未移动。");
			const revision = hashText(JSON.stringify([id, space.id, title, from, to, key]));
			return { from, to, name, revision, identity: key, blocked: undefined };
		} catch { return blocked("原目录不可用或路径异常，未移动。"); }
	}
	apply(id: string, revision: string) {
		const directory = this.deps.courses;
		const index = directory.read();
		const space = spaceForCourse(index, id);
		const plan = this.plan(index, id);
		requireCourse(plan?.identity && plan.revision === revision, plan?.blocked ?? "目录或标题已改变，请重新预览。", 409);
		const from = index.courses[id]!.folder!;
		const move = { space: space.id, output: space.output, from, to: plan.name, identity: plan.identity };
		const source = child(space, from), target = child(space, move.to);
		// Journal before the only physical operation. A restart can tell which
		// side owns the original directory even between individual task writes.
		directory.edit(i => { (i.moving ??= {})[id] = move; });
		try {
			// A case-insensitive volume can report the source under both
			// spellings. Only the very same directory may be renamed in place.
			const sameEntry = from.toLowerCase() === move.to.toLowerCase() && identity(target) === move.identity;
			requireCourse(identity(source) === move.identity && (sameEntry || !fs.lstatSync(target, { throwIfNoEntry: false })),
				"目录已改变，请重新预览。", 409);
			fs.renameSync(source, target);
		} catch (e) {
			directory.edit(i => { delete i.moving?.[id]; });
			throw e instanceof CourseError ? e : new CourseError("无法同步目录名，请关闭正在占用目录的程序后重试。", 409);
		}
		this.recover(id);
	}
	private recover(id: string) {
		const index = this.deps.courses.read();
		const move = index.moving?.[id];
		if (!move) return;
		const space = spaceForCourse(index, id);
		const prefs = index.courses[id]!;
		requireCourse(space.id === move.space && space.output === move.output && prefs.folder === move.from &&
			prefs.permission !== "read-only", "课程目录设置已改变。", 409);
		const source = child(space, move.from), target = child(space, move.to);
		const names = move.from.toLowerCase() === move.to.toLowerCase() ? fs.readdirSync(path.dirname(source)) : null;
		if (identity(source) === move.identity && (names ? names.includes(move.from) && !names.includes(move.to) : !fs.existsSync(target))) {
			this.deps.courses.edit(i => { delete i.moving?.[id]; });
			return;
		}
		requireCourse((names ? !names.includes(move.from) && names.includes(move.to) : !fs.existsSync(source)) &&
			identity(target) === move.identity, "无法确认原目录的位置。", 409);
		const change = { course: id, from: move.output + "/" + move.from, to: move.output + "/" + move.to };
		this.deps.relocate(space, change);
		this.deps.courses.edit(i => {
			i.courses[id]!.folder = move.to;
			delete i.moving?.[id];
			delete i.pendingTitles?.[id];
		});
		emit("workspace-changed", { folderChange: change });
	}
}
