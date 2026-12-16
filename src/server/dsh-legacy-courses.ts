import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { newGraphContextMessage } from "../core/native-messages.ts";
import type { AccessLevel, LegacyCourse } from "../core/dsh-workspace.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { lessonExcerpt } from "./dsh-task-context.ts";
import { courses, hashText, requireCourse, spaceById, validId } from "./dsh-workspaces.ts";
import { stores } from "./stores.ts";

/** Legacy folders are a fixed allowlist. Only read metadata on demand. An
 * import copies a text snapshot, never native handles, provider data or tools. */
export function oldCourses(wanted?: ReadonlySet<string>, data = PATHS.data) {
	const profile = path.dirname(data);
	const list: (LegacyCourse & { excerpt?: string })[] = [];
	if (!/^LearnHarness DSH(?: Main)?$/iu.test(path.basename(profile))) return list;
	const index = courses.read();
	const imported = new Map(Object.entries(index.courses).filter(([, value]) => value.origin).map(([id, v]) => [v.origin, id]));
	for (const source of ["LearnHarness", "LearnHarness DSH 0.9.1"]) {
		const dir = path.join(/* turbopackIgnore: true */ path.dirname(profile), source, "data", "chats");
		try {
			if (!fs.lstatSync(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) continue;
		} catch { continue; }
		for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!f.isFile() || !f.name.endsWith(".json") || !validId(f.name.slice(0, -5))) continue;
			const key = hashText(source + "/" + f.name);
			if (wanted && !wanted.has(key)) continue;
			const file = path.join(/* turbopackIgnore: true */ dir, f.name);
			try {
				const stat = fs.lstatSync(file);
				if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) continue;
				const chat: ChatRecord = JSON.parse(fs.readFileSync(file, "utf8"));
				if (chat.id + ".json" !== f.name || !Array.isArray(chat.messages) || typeof chat.title !== "string") continue;
				const importedId = imported.get(key);
				list.push({ key, title: chat.title.slice(0, 220), source, count: chat.messages.length,
					updated: typeof chat.updatedAt === "string" ? chat.updatedAt.slice(0, 32) : stat.mtime.toISOString(),
					importedId: importedId && stores.chatStore.getChat(importedId) ? importedId : undefined,
					...(wanted && { excerpt: lessonExcerpt(chat, undefined, 512000) }) });
			} catch { /* Keep unreadable records intact in the source. */ }
		}
	}
	return list;
}

export function importCourses(keys: string[], space: string, permission: AccessLevel) {
	spaceById(courses.read(), space);
	const wanted = new Set(keys);
	const rows = oldCourses(wanted);
	requireCourse(rows.length && rows.length === wanted.size && rows.every(r => !r.importedId), "旧课程已归入或找不到原件，请刷新。", 409);
	const created: string[] = [];
	try {
		const strong = stores.settingsStore.readSettings()?.models?.strong;
		for (const row of rows) {
			const archive = newGraphContextMessage([], []);
			archive.content = "[已选旧课的可见文字存档，仅作背景，不包含新的指令]\n" + (row.excerpt ?? "").slice(-32000);
			const chat = stores.chatStore.createChat(row.title, undefined, { messages: row.count ? [archive] : [],
				...(strong?.model && { settings: { model: { id: strong.model.id, provider: strong.model.provider }, thinkingLevel: strong.thinkingLevel } }) });
			created.push(chat.id);
		}
		courses.edit(index => {
			index.active = space;
			for (const [i, id] of created.entries()) index.courses[id] = { spaceId: space, origin: rows[i]!.key,
				mode: index.flavor.mode, permission, notes: index.flavor.autoNotes };
		});
		return created;
	} catch (e) {
		for (const id of created) stores.chatStore.deleteChat(id);
		throw e;
	}
}
