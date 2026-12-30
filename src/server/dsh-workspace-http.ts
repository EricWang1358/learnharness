import { retestKey, selectedRetests } from "../core/retest-ref.ts";
import { desktopAPIAuthorized } from "./desktop-access.ts";
import { restartPending, reserveIdleRestart } from "./turn-liveness.ts";
import { classroomWorkRunning } from "./dsh-chat.ts";
import { assistantQueue, runWhilePaused, desktopClassroom, defaultCoursePermission, dshPickerModels, dshProviders } from "./dsh-runtime.ts";
import { classroomDesktop, courses, CourseError, relativeName, requireCourse, resolveMember,
	spaceById, spaceForCourse, validId } from "./dsh-workspaces.ts";
import { browseWorkspace, workspaceFile, workspaceFolder, workspacePreview, writeNote } from "./dsh-files.ts";
import { activity, changed } from "./dsh-activity.ts";
import { mastery } from "./dsh-evidence.ts";
import { classroomSync } from "./dsh-classroom-sync.ts";
import { desktopSource, sharedHistory, useCourseBook } from "./dsh-sync-book.ts";
import { desktopSearchTarget } from "./dsh-sync-projection.ts";
import { desktopPending } from "./dsh-answer-drafts.ts";
import { allLearningHeatmap, classroomSearch, learningHeatmap } from "../../dsh-plugin/sync/store.mjs";
import type { DraftCommand } from "../../dsh-plugin/sync/answer-drafts.mjs";
import { retryBusy } from "../../dsh-plugin/sync/busy.mjs";
import { coursePhoneRequest, exportRetestQuestions, retestCandidates, retestRequest } from "./dsh-retest.ts";
import { suggestRetest } from "./dsh-retest-order.ts";
import { creatorHistory, creatorRevisions, interludesRunning } from "./dsh-interlude.ts";
import { importCourses, oldCourses } from "./dsh-legacy-courses.ts";
import { chooseLane, isAccess, isDshMode, type AssistantModel, type WorkspaceFile, type WorkspaceView } from "../core/dsh-workspace.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { graphToolsEnabled } from "../core/settings-resolution.ts";
import { isLinkProposal, KNOWLEDGE_LINK_TOOL } from "../core/knowledge-links.ts";
import { studyGraphFor } from "./graph.ts";
import { studyLinks } from "./study-link-store.ts";
import { CONFIDENCE_STOPS } from "../core/question-core.ts";

const respond = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
function failure(e: unknown) {
	if (e instanceof CourseError) return respond({ error: e.message }, e.status);
	const code = (e as NodeJS.ErrnoException)?.code;
	if (code === "ENOENT" || code === "ENOTDIR") return respond({ error: "目录或文件已移动，请检查工作区。" }, 404);
	if (code === "EACCES" || code === "EPERM") return respond({ error: "系统拒绝访问，请确认文件权限。" }, 403);
	return respond({ error: "工作区操作没有完成，请检查本机 DSH 和文件夹。" }, 503);
}
function check(req: Request) {
	requireCourse(classroomDesktop() && desktopAPIAuthorized(req.headers), "仅限学习版桌面窗口。", 403);
}
export async function dshWorkspaceGet(req: Request) {
	try {
		check(req);
		const catalog = await desktopClassroom().permissions();
		const queue = assistantQueue();
		const { courses: prefs, active, flavor, spaces } = courses.read();
		const state: WorkspaceView = {
			active, spaces, flavor, tasks: queue.list(),
			// Keep the queue on the server. All the dock needs is its length.
			courses: Object.fromEntries(Object.entries(prefs).map(([id, { retestBatch, syncId: _key, syncDirectory: _path, ...course }]) =>
				[id, retestBatch ? { ...course, retestTotal: retestBatch.items.length } : course])),
			creator: creatorRevisions(),
			interludeRunning: interludesRunning(),
			defaultPermission: isAccess(catalog.defaultPreset) ? catalog.defaultPreset : "read-only",
			permissions: catalog.options.filter(o => isAccess(o.value)),
			defaultPermissions: catalog.defaultOptions.filter(o => isAccess(o.value)),
			approvals: Array.from(activity.approvals.values(), a => ({ ...a, task: queue.taskForSession(a.sessionId) })),
			traces: Object.fromEntries([...activity.traces].filter(([id]) => prefs[id])),
		};
		return respond({ ...state, classroomSync: true, answerDrafts: true });
	} catch (e) { return failure(e); }
}

function checkedString(value: unknown, max = 200) {
	requireCourse(typeof value === "string" && value.length <= max, "参数无效。");
	return value;
}
function ids(value: unknown) {
	requireCourse(Array.isArray(value) && value.length && value.length <= 200 && value.every(validId), "请先选择课程。");
	return value as string[];
}
function courseId(value: unknown) {
	requireCourse(validId(value) && stores.chatStore.getChat(value), "没有找到这节课。", 404);
	return value;
}
async function permission(input: Record<string, unknown>, global = false) {
	const { permission: value, confirmed } = input;
	requireCourse(isAccess(value), "权限选项无效。");
	const options = await desktopClassroom().permissions();
	requireCourse((global ? options.defaultOptions : options.options).some(o => o.value === value), "DSH 当前不可用此权限。");
	requireCourse(value !== "danger-full-access" || confirmed === true, "请确认允许完全权限。");
	return value;
}
function ok(payload: object = {}) { changed(); return respond({ ok: true, ...payload }); }
async function handle(req: Request, b: Record<string, unknown>) {
	const { action, course, task } = b;
	if (action === "reserve-restart") {
		requireCourse(process.env.LH_DESKTOP_API_SECRET && req.headers.get("x-lh-picker") === process.env.LH_DESKTOP_API_SECRET, "仅限桌面更新器。", 403);
		const busy = classroomWorkRunning() || interludesRunning().length > 0 || activity.approvals.size > 0 || assistantQueue().workRunning();
		return respond({ idle: !busy && reserveIdleRestart() });
	}
	requireCourse(!restartPending(), "应用即将重启，请稍后再试。", 409);
	if (action === "classroom-search") {
		const index = courses.read();
		const spaces = b.space === undefined ? index.spaces : [spaceById(index, checkedString(b.space))];
		return respond(await classroomSearch(spaces, b, courses.syncRoot, req.signal, ({ space, channel, source, row }) => {
			if (channel !== "desktop") return;
			const current = courses.read();
			if (!current.spaces.some(s => s.id === space.id && s.root === space.root)) return;
			const id = Object.keys(current.courses).find(key => validId(key) && current.courses[key]?.spaceId === space.id &&
				!current.moving?.[key] && desktopSource(key) === source);
			const record = id && stores.chatStore.getChat(id);
			if (record && record.id === id) return desktopSearchTarget(record, row);
		}));
	}
	if (action === "learning-heatmap-all") {
		return respond(await allLearningHeatmap(courses.read().spaces.map(s => s.root), courses.syncRoot, req.signal));
	}
	if (action === "learning-heatmap") {
		const space = spaceById(courses.read(), checkedString(b.space));
		return respond(learningHeatmap(space.root, courses.syncRoot));
	}
	if (action === "sync-courses") {
		const result = await classroomSync().refresh(false, b.verifyFiles === true);
		if (result.added) changed();
		return respond(result);
	}
	if (action === "answer-drafts") {
		const id = courseId(course);
		const result = await retryBusy(() => {
			requireCourse(!restartPending(), "应用即将重启，请稍后再试。", 409);
			const index = courses.read();
			requireCourse(spaceForCourse(index, id).id === b.space, "工作区已更改，请刷新。", 409);
			const record = stores.chatStore.getChat(id);
			requireCourse(record && record.id === id, "没有找到这节课。", 404);
			const native = b.native === undefined ? undefined : desktopPending(record, b.native);
			requireCourse(b.native === undefined || native, "原题已变更，请重新进入课堂。", 409);
			return useCourseBook(courses, id, (book, key) =>
				book.drafts(key, b.command as DraftCommand, native), index);
		}, { signal: req.signal });
		requireCourse(result, "课程正在同步，请稍后重试。", 409);
		return respond(result);
	}
	if (action === "sync-history") {
		const id = courseId(course);
		const index = courses.read();
		const space = spaceForCourse(index, id);
		requireCourse(space.id === b.space, "工作区已更改，请刷新。", 409);
		return respond(sharedHistory(courses, id, index) ?? null);
	}
	if (action === "register" || action === "folder") {
		requireCourse(process.env.LH_DESKTOP_API_SECRET && req.headers.get("x-lh-picker") === process.env.LH_DESKTOP_API_SECRET, "请使用系统文件夹选择器。", 403);
		if (action === "register") return ok({ space: courses.register(checkedString(b.root, 2048)) });
		return respond({ folder: workspaceFolder(spaceById(courses.read(), checkedString(b.space)), checkedString(b.at, 1400)) });
	}
	if (action === "switch") {
		courses.edit(index => { index.active = b.space === null ? undefined : spaceById(index, checkedString(b.space)).id; });
		return ok();
	}
	if (action === "legacy") return respond(oldCourses());
	if (action === "preview-folders") return respond(assistantQueue().folders.preview(checkedString(b.space)));
	if (action === "sync-folder") {
		assistantQueue().folders.apply(courseId(course), checkedString(b.revision));
		return ok();
	}
	if (action === "legacy-view") {
		const row = oldCourses(new Set([checkedString(b.key)]))[0];
		requireCourse(row, "没有找到旧课程。", 404);
		return respond(row);
	}
	if (action === "import") return ok({ courses: importCourses(ids(b.keys), checkedString(b.space), await defaultCoursePermission()) });
	if (action === "bind") {
		const list = ids(b.ids).map(courseId);
		courses.bind(list, checkedString(b.space), await defaultCoursePermission());
		return ok();
	}
	if (action === "output") {
		const output = relativeName(b.output);
		requireCourse(!output.split("/").some(p => p.startsWith(".")), "请指定可见的笔记目录。");
		courses.edit(index => {
			const space = spaceById(index, checkedString(b.space));
			requireCourse(!Object.values(index.moving ?? {}).some(m => m.space === space.id), "请先复核未完成的目录同步。", 409);
			resolveMember(space, output, { directory: true });
			space.output = output;
		});
		return ok();
	}
	if (action === "default-permission") {
		requireCourse(await desktopClassroom().updateDefaultPermission(await permission(b, true)), "DSH 没有保存默认权限，请刷新设置。", 409);
		return ok();
	}
	if (action === "course") {
		const id = courseId(course);
		const access = b.permission === undefined ? undefined : await permission(b);
		if (!courses.read().courses[id]) {
			const fallback = access ?? await defaultCoursePermission();
			courses.edit(index => { index.courses[id] ??= { permission: fallback, mode: "learn", notes: false }; });
		}
		courses.edit(index => {
			const c = index.courses[id]!;
			if (access) c.permission = access;
			if (b.mode !== undefined) {
				requireCourse(isDshMode(b.mode), "模式无效。");
				c.mode = b.mode;
				delete c.nextLane;
				delete c.lastLane;
				delete c.lastAssistant;
			}
			if (b.nextLane !== undefined) {
				requireCourse(c.mode === "smart" && (b.nextLane === "learn" || b.nextLane === "create" || b.nextLane === null), "本轮模式无效。");
				c.nextLane = b.nextLane ?? undefined;
			}
			if (typeof b.notes === "boolean") c.notes = b.notes;
		});
		if (access && access !== "read-only") assistantQueue().allow(id);
		return ok();
	}
	if (action === "models" || action === "assistant-routes" || action === "assistant-limits") {
		const models = (await dshPickerModels()).map(m => ({ provider: m.provider, model: m.id, name: m.name }));
		const route = (value: unknown) => {
			const pick = value as Partial<AssistantModel> | null;
			const found = models.find(m => m.provider === pick?.provider && m.model === pick.model);
			requireCourse(found, "请选择当前可用的 DSH 模型。");
			return { provider: found.provider, model: found.model };
		};
		const revision = b.revision;
		if (action !== "models") {
			requireCourse(typeof revision === "number" && Number.isSafeInteger(revision), "请刷新子代理设置。", 409);
			const stale = () => { throw new CourseError("子代理配置未保存，请重新打开设置并核对最新值。", 409); };
			if (action === "assistant-limits") {
				const { maxDepth, maxActiveSubagents } = b;
				requireCourse(typeof maxDepth === "number" && Number.isSafeInteger(maxDepth) && maxDepth >= 0 &&
					typeof maxActiveSubagents === "number" && Number.isSafeInteger(maxActiveSubagents) && maxActiveSubagents >= 1,
					"委派深度须为非负整数，并发上限须为正整数。");
				await dshProviders({ action, revision, limits: { maxDepth, maxActiveSubagents } }).catch(stale);
				assistantQueue().refreshLimits();
			} else {
				const allowed = b.allowedModels;
				requireCourse(allowed === null || (Array.isArray(allowed) && allowed.length > 0 && allowed.length <= models.length),
					"请选择至少一个子代理可用模型。");
				requireCourse("defaultModel" in b, "请选择默认模型或沿用主模型。");
				await dshProviders({ action, revision, defaultModel: b.defaultModel === null ? undefined : route(b.defaultModel),
					allowedModels: allowed?.map(route) }).catch(stale);
			}
			changed();
		}
		const { subagent } = await dshProviders({ action: "list" });
		const allowed = subagent?.allowedModels;
		return respond({ ...subagent, catalog: models, models: models.filter(m => !allowed?.length
			|| allowed.some(a => a.provider === m.provider && a.model === m.model)) });
	}
	if (action === "flavor") {
		let model: AssistantModel | undefined;
		if (b.role && b.model !== null) {
			const pick = b.model as Partial<AssistantModel> | undefined;
			const allowed = (await dshProviders({ action: "list" })).subagent?.allowedModels;
			requireCourse(pick?.provider && pick.model && (await dshPickerModels()).some(m => m.provider === pick.provider && m.id === pick.model)
				&& (!allowed?.length || allowed.some(m => m.provider === pick.provider && m.model === pick.model)), "请选择 DSH 允许的可用模型。");
			model = { provider: pick.provider, model: pick.model };
		}
		courses.edit(({ flavor }) => {
			if (b.mode !== undefined) {
				requireCourse(isDshMode(b.mode), "模式无效。");
				flavor.mode = b.mode;
			}
			if (typeof b.autoNotes === "boolean") flavor.autoNotes = b.autoNotes;
			if (b.defaultConfidence !== undefined) {
				requireCourse(typeof b.defaultConfidence === "number" && CONFIDENCE_STOPS.includes(b.defaultConfidence), "请选择有效的把握度。");
				flavor.defaultConfidence = b.defaultConfidence;
			}
			if (b.role === "assistant") flavor.assistant = model;
			if (b.role === "notes" || b.role === "handout" || b.role === "work") (flavor.roles ??= {})[b.role] = model;
		});
		return ok();
	}
	if (action === "approval") {
		const a = activity.approvals.get(checkedString(b.requestId));
		requireCourse(a && a.sessionId === b.session && typeof b.allow === "boolean", "这次审批已经失效。", 409);
		requireCourse(await desktopClassroom().answerApproval(a.sessionId, a.requestId, b.allow), "这次审批已经结束。", 409);
		return ok();
	}
	if (action === "mastery") return respond(mastery(b.space ? checkedString(b.space) : undefined));
	if (action === "retest-suggest") {
		const candidates = retestCandidates(courses, stores.chatStore, b);
		// Don't silently widen the scope if evidence changed in another window.
		const expected = b.expected;
		requireCourse(Array.isArray(expected) && expected.length === candidates.length &&
			candidates.every(({ id, course, questionVersion }, i) => expected[i]?.id === id && expected[i]?.course === course
				&& (expected[i].questionVersion === undefined || expected[i].questionVersion === questionVersion)),
		"题单已变化，请刷新后再选题。", 409);
		const plan = await suggestRetest(candidates, typeof b.goal === "string" ? b.goal : "", req.signal, b.language === "en" ? "en" : "zh");
		const chosen = new Set(plan.items.map(retestKey));
		return respond({ scope: plan.scope, items: selectedRetests(candidates, chosen) });
	}
	if (action === "retest-export") return respond(exportRetestQuestions(courses, stores.chatStore, b));
	if (action === "course-phone-list" || action === "course-phone-export")
		return respond(coursePhoneRequest(courses, stores.chatStore, b));
	if (action === "retest-list" || action === "retest-detail" || action === "retest-record") {
		const data = retestRequest(courses, stores.chatStore, b);
		if (action === "retest-record") changed();
		return respond(data);
	}
	if (action === "task") return respond(assistantQueue().detail(checkedString(task)));
	if (action === "resolve") {
		const next = b.next;
		requireCourse(next === "merge" || next === "resume" || next === "keep" || next === "cancel", "任务操作无效。");
		assistantQueue().resolve(checkedString(task), next, typeof b.revision === "string" ? b.revision : undefined,
			typeof b.text === "string" ? b.text : undefined);
		return ok();
	}
	const id = courseId(course);
	if (action === "study-links") {
		const batch = checkedString(b.batch);
		// Accept an opaque receipt reference, never client-provided endpoints,
		// scope or reasons. The model-facing tool itself cannot invoke this path.
		const record = stores.chatStore.getChat(id)!;
		const result = record.messages.find(m => m.role === "toolResult" && m.toolName === KNOWLEDGE_LINK_TOOL &&
			!m.isError && isLinkProposal(m.details) && m.details.id === batch);
		const proposal = result?.role === "toolResult" ? result.details : null;
		requireCourse(isLinkProposal(proposal), "这条串联建议已失效，请重新生成。", 404);
		if (b.operation === "status") return respond({ saved: studyLinks.saved(id, batch) });
		if (b.operation === "undo") {
			studyLinks.undo(id, batch);
			return ok({ saved: false });
		}
		requireCourse(b.operation === "save", "无效的串联操作。");
		requireCourse(graphToolsEnabled(effectiveSettings()), "图谱或图谱工具已关闭，未保存虚线。", 403);
		studyLinks.confirm(id, proposal, studyGraphFor(id, proposal.scope));
		return ok({ saved: true });
	}
	if (action === "creator-read") return respond(creatorHistory(id));
	if (action === "creator") return ok({ turn: await runWhilePaused(id, checkedString(b.text, 32000)) });
	if (action === "ask-teacher") return ok({ turn: await runWhilePaused(id, checkedString(b.text, 32000), {
		messageId: checkedString(b.messageId, 1024), toolCallId: checkedString(b.toolCallId, 1024),
	}) });
	const index = courses.read();
	const space = spaceForCourse(index, id);
	if (action === "wrap-up-notes") return ok(assistantQueue().wrapUp(id));
	if (action === "delegate") {
		const kind = b.kind;
		const request = checkedString(b.request, 8000);
		requireCourse(kind === "notes" || kind === "handout" || kind === "work", "请选择任务类型。");
		const prefs = index.courses[id]!;
		if (b.fromConversation === true && prefs.mode === "smart") {
			requireCourse(chooseLane(prefs, request, true) !== "create", "本轮由主代理处理，请刷新后重新发送。", 409);
		}
		const tasks = [assistantQueue().add(id, kind, request)];
		if (kind === "notes" && b.handout === true) tasks.push(assistantQueue().add(id, "handout", request));
		if (b.fromConversation === true && index.courses[id]?.mode === "smart") courses.edit(i => {
			const c = i.courses[id]!;
			c.lastAssistant = true;
			c.lastLane = "learn";
			delete c.nextLane;
		});
		return ok({ tasks });
	}
	if (action === "list") return respond(browseWorkspace(space, checkedString(b.at, 1400)));
	if (action === "preview") return respond(workspacePreview(space, checkedString(b.path, 1400)));
	if (action === "read") return respond(workspaceFile(space, checkedString(b.path, 1400)));
	if (action === "save") {
		const base = b.base as WorkspaceFile;
		requireCourse(base && typeof base.path === "string" && typeof base.text === "string" && typeof base.exists === "boolean"
			&& typeof base.revision === "string" && typeof b.text === "string", "笔记内容无效。");
		const result = writeNote(space, index.courses[id]!.permission, base, b.text);
		if (result.ok) changed();
		return respond(result);
	}
	throw new CourseError("不支持的工作区操作。");
}

export async function dshWorkspacePost(req: Request) {
	try {
		check(req);
		requireCourse(req.headers.get("x-lh-workspace") === "1" && req.headers.get("content-type")?.split(";")[0] === "application/json", "无效的工作区请求。", 403);
		const limit = 6 * 1024 * 1024;
		requireCourse(Number(req.headers.get("content-length") ?? 0) <= limit, "内容过大。", 413);
		const raw = await req.text();
		requireCourse(Buffer.byteLength(raw) <= limit, "内容过大。", 413);
		let body: unknown;
		try { body = JSON.parse(raw); } catch { throw new CourseError("请求格式无效。"); }
		requireCourse(body && typeof body === "object" && !Array.isArray(body), "请求格式无效。");
		return await handle(req, body as Record<string, unknown>);
	} catch (e) { return failure(e); }
}
