import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import type { AccessLevel, FileEntry, LearningSpace, WorkspaceFile } from "../core/dsh-workspace.ts";
import { mergeNote } from "../core/dsh-merge.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { hashText, relativeName, requireCourse, resolveMember } from "./dsh-workspaces.ts";

const TEXT_LIMIT = 2 * 1024 * 1024;
const ignore = /^(?:\.DSHLearn|\.git|node_modules|\.env(?:\..*)?|\.ssh|\.npmrc|.*-credentials\.json|auth\.json|.*\.(?:pem|key|pfx))$/iu;
export function checkAccess(level: AccessLevel) {
	requireCourse(level === "workspace-write" || level === "danger-full-access", "本课为仅查看，文件保持不变。", 403);
}
function publicPath(name: string, directory = false) {
	const target = relativeName(name, directory);
	requireCourse(!target.split("/").some(part => ignore.test(part)), "此文件由本机应用管理，不能在这里打开。", 403);
	return target;
}
export function browseWorkspace(space: LearningSpace, at: string) {
	const dir = publicPath(at, true);
	const root = resolveMember(space, dir, { directory: true });
	const files: FileEntry[] = [];
	for (const e of fs.readdirSync(root, { withFileTypes: true })) {
		if (e.isSymbolicLink() || (!e.isFile() && !e.isDirectory()) || ignore.test(e.name)) continue;
		const name = dir ? dir + "/" + e.name : e.name;
		try {
			const file = resolveMember(space, name, { directory: e.isDirectory() });
			files.push({ path: name, name: e.name, folder: e.isDirectory(), bytes: e.isDirectory() ? 0 : fs.statSync(file).size });
		} catch { continue; }
		if (files.length >= 600) break;
	}
	return files.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name, "zh-CN"));
}
export function workspaceFile(space: LearningSpace, name: string): WorkspaceFile {
	const target = publicPath(name);
	const file = resolveMember(space, target);
	if (!fs.existsSync(file)) return { path: target, text: "", revision: "new", exists: false };
	const stat = fs.lstatSync(file);
	requireCourse(stat.isFile() && stat.size <= TEXT_LIMIT, "仅预览 2 MiB 以内的 UTF-8 文本文件。");
	const bytes = fs.readFileSync(file);
	let text: string;
	try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
	catch { text = "\0"; }
	requireCourse(!text.includes("\0"), "该文件不是可预览的 UTF-8 文本。");
	return { path: target, text, revision: hashText(text), exists: true };
}

export function writeNote(space: LearningSpace, permission: AccessLevel, base: WorkspaceFile, text: string) {
	checkAccess(permission);
	requireCourse(/\.(?:md|markdown)$/iu.test(base.path) && typeof text === "string" && !text.includes("\0")
		&& Buffer.byteLength(text) <= TEXT_LIMIT, "仅支持保存 2 MiB 以内的 Markdown。");
	requireCourse(base.revision === (base.exists ? hashText(base.text) : "new") &&
		(base.exists || base.text === ""), "请重新读取原件。", 409);
	const current = workspaceFile(space, base.path);
	const merged = mergeNote(base.text, current.text, text);
	if (!merged.ok || current.exists !== base.exists) return { ok: false as const, current, incoming: text };
	requireCourse(Buffer.byteLength(merged.text) <= TEXT_LIMIT, "合并后的文件超过了 2 MiB。");
	const file = resolveMember(space, current.path, { createParents: true });
	const latest = workspaceFile(space, current.path);
	if (latest.revision !== current.revision) return { ok: false as const, current: latest, incoming: text };
	if (current.exists) {
		if (current.text !== merged.text) writeFileAtomicSync(file, merged.text, { mode: fs.statSync(file).mode & 0o777 });
	} else {
		try { fs.writeFileSync(file, merged.text, { flag: "wx", mode: 0o600 }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			return { ok: false as const, current: workspaceFile(space, base.path), incoming: text };
		}
	}
	const saved = workspaceFile(space, current.path);
	if (saved.text !== merged.text) return { ok: false as const, current: saved, incoming: text };
	return { ok: true as const, file: saved, merged: base.revision !== current.revision };
}

export function workspaceFolder(space: LearningSpace, at: string) {
	const folder = resolveMember(space, publicPath(at, true), { directory: true });
	requireCourse(fs.existsSync(folder) && fs.statSync(folder).isDirectory(), "目录尚未创建。");
	return path.resolve(/* turbopackIgnore: true */ folder);
}

export function workspacePreview(space: LearningSpace, name: string) {
	const file = resolveMember(space, publicPath(name));
	const mime = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
		[".webp", "image/webp"], [".gif", "image/gif"], [".pdf", "application/pdf"]]).get(path.extname(name).toLowerCase());
	const stat = fs.lstatSync(file);
	requireCourse(mime && stat.isFile() && stat.size <= 12 * 1024 * 1024, "仅预览 12 MiB 以内的图片或 PDF。");
	return { mime, data: fs.readFileSync(file).toString("base64") };
}
