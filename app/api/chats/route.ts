import { isDeepStrictEqual } from "node:util";
import {
	chainsForSelection, danglingQuestionOf, formatChainLine, isAccess, isDshMode, MAX_GRAPH_CONTEXT_PICKS, newGraphContextMessage,
	phaseAt3Lh, productDshModelStatus, THINKING_LEVELS, type ChatListItem, type ChatSettings, type GraphContextPick, type RetestBatch,
} from "@/src/core";
import {
	classroomDesktop, compactionInFlight, CourseError, courses, createChat, defaultCoursePermission, desktopAPIAuthorized, desktopClassroom, prepareRetestBatch,
	isTurnRunning, lessonClarifications, listChats, markNewPrivateDshBetaCourse, notifyCourseChange, retestAttachmentImages,
	privateDshBetaApiMatches, privateDshBetaCourseIds, privateDshBetaDenied, privateDshBetaOwnsCourse,
	privateDshBetaRequested, privateDshBetaRequestAuthorized, privateDshBetaRuntimePresent,
	privateDshBetaUnavailable, readPrivateBetaDshDefault, readSettingsRecord, stores, titleFromPrompt,
} from "@/src/server";

type BetaPinnedSettings = ChatSettings & Required<Pick<ChatSettings, "model">>;
type PrivateBetaBirthPin = { kind: "pin"; settings: BetaPinnedSettings } | { kind: "missing" } | { kind: "invalid" };

async function privateDshBetaBirthPin(): Promise<PrivateBetaBirthPin> {
	// A distinctly stamped product never substitutes an App Strong slot
	// for the already-configured native profile. Keep the diagnostic path
	// compatible with its old isolated test fixtures.
	const nativeProduct = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
	const strong = nativeProduct ? undefined : readSettingsRecord()?.models?.strong;
	if (strong?.model) return {
		kind: "pin", settings: {
			model: { provider: strong.model.provider, id: strong.model.id },
			...(strong.thinkingLevel === undefined ? {} : { thinkingLevel: strong.thinkingLevel }),
		},
	};
	// Read one explicitly persisted choice over the existing worker IPC.
	// A native choice is not a new App-wide model or credential setting.
	const selected = await readPrivateBetaDshDefault();
	if (nativeProduct) {
		const state = productDshModelStatus(selected);
		if (state.status === "not-configured") return { kind: "missing" };
		const { provider, model: id, effort } = state.selection;
		return { kind: "pin", settings: { model: { provider, id }, ...(effort === undefined ? {} : { thinkingLevel: effort }) } };
	}
	if (selected === undefined) return { kind: "missing" };
	if (typeof selected.provider !== "string" || !selected.provider || selected.provider !== selected.provider.trim() ||
		typeof selected.model !== "string" || !selected.model || selected.model !== selected.model.trim()) return { kind: "invalid" };
	const model = { provider: selected.provider, id: selected.model };
	if (selected.effort === undefined) return { kind: "pin", settings: { model } };
	const thinkingLevel = THINKING_LEVELS.find(level => level === selected.effort);
	return thinkingLevel === undefined ? { kind: "invalid" } : { kind: "pin", settings: { model, thinkingLevel } };
}

async function createPrivateDshBetaCourse(req: Request): Promise<Response> {
	if (!privateDshBetaRequestAuthorized(req) || !privateDshBetaApiMatches(req, "create")) return privateDshBetaDenied();
	const body = await req.json().catch(() => null) as { title?: unknown } | null;
	if (!body || typeof body.title !== "string" || !body.title.trim() || Buffer.byteLength(body.title) > 24 * 1024 ||
		Object.keys(body).some(key => key !== "title")) return Response.json({ error: "Only a new ordinary lesson is available in the private DSH beta." }, { status: 400 });
	if (!privateDshBetaRuntimePresent()) return privateDshBetaUnavailable();
	const product = process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
	const occupied = () => product && privateDshBetaCourseIds().length > 0;
	const existing = () => Response.json({ error: "Open the existing lesson in this private beta.", code: "dsh_lesson_exists" },
		{ status: 409, headers: { "Cache-Control": "no-store" } });
	if (occupied()) return existing();
	let pin: PrivateBetaBirthPin;
	try { pin = await privateDshBetaBirthPin(); }
	catch { return privateDshBetaUnavailable(); }
	// The child/profile may have retired while the native read was pending.
	if (!privateDshBetaRuntimePresent() || !privateDshBetaRequestAuthorized(req) || req.signal.aborted) return privateDshBetaUnavailable();
	// The native writer admits a single fresh course. Recheck after the
	// asynchronous read before the synchronous create-and-mark section.
	if (occupied()) return existing();
	if (pin.kind !== "pin") return Response.json({
		error: process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1"
			? "No compatible default is configured in this beta’s DSH profile."
			: "Choose a compatible default model in the native DSH Settings before opening a private beta lesson.",
		...(pin.kind === "missing" ? { code: "dsh_native_settings_required" } : {}),
	}, { status: 503, headers: { "Cache-Control": "no-store" } });
	let chat: ReturnType<typeof createChat> | undefined;
	try {
		chat = createChat(titleFromPrompt(body.title));
		stores.chatStore.saveSettings(chat.id, pin.settings);
		const saved = stores.chatStore.getChat(chat.id);
		const model = saved?.settings?.model;
		if (!saved || saved.id !== chat.id || saved.createdAt !== chat.createdAt || !model ||
			model.provider !== pin.settings.model.provider || model.id !== pin.settings.model.id ||
			saved.settings?.thinkingLevel !== pin.settings.thinkingLevel || !markNewPrivateDshBetaCourse(saved)) {
			throw new Error("Unable to record private beta ownership");
		}
	} catch {
		// Only this freshly generated empty record can be rolled back. No
		// unmarked record is readable, even if removal itself were to fail.
		if (chat) stores.chatStore.deleteChat(chat.id);
		return privateDshBetaUnavailable();
	}
	return Response.json({ id: chat.id, title: chat.title }, { headers: { "Cache-Control": "no-store" } });
}

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
export function GET(): Promise<Response>;
export function GET(req: Request): Promise<Response>;
export async function GET(req?: Request): Promise<Response> {
	if (privateDshBetaRequested()) {
		if (!req || !privateDshBetaRequestAuthorized(req) || !privateDshBetaApiMatches(req, "list")) return privateDshBetaDenied();
		const chats = privateDshBetaCourseIds().flatMap<ChatListItem>(id => {
			const chat = stores.chatStore.getChat(id);
			if (!chat || !privateDshBetaOwnsCourse(chat)) return [];
			const { title, createdAt, updatedAt, messages, settings } = chat;
			return [{
				id, title, createdAt, updatedAt, settings, kind: "teach", messageCount: messages.length,
				phase: phaseAt3Lh(messages), pendingQuestion: danglingQuestionOf(messages) !== null,
				pendingProblem: false, busy: isTurnRunning(id), compacting: false,
			}];
		}).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		return Response.json({ chats }, { headers: { "Cache-Control": "no-store" } });
	}
	const chats: ChatListItem[] = listChats().map((c) => ({
		...c,
		pendingQuestion: c.pendingQuestion || !!lessonClarifications()?.clarification(c.id),
		busy: isTurnRunning(c.id),
		compacting: compactionInFlight(c.id),
	}));
	return Response.json({ chats });
}

export async function POST(req: Request) {
	if (privateDshBetaRequested()) return createPrivateDshBetaCourse(req);
	const body = (await req.json().catch(() => ({}))) as { title?: unknown; kind?: unknown; graphContext?: unknown; retestBatch?: unknown;
		workspace?: { mode?: unknown; permission?: unknown; confirmed?: unknown; space?: unknown } } | null;
	if (body === null) return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	const title = typeof body.title === "string" ? body.title : "";
	// Practice sessions (owner, 2026-10-04): kind "practice" marks the
	// record — the practice agent + its tools from turn 1, no extraction.
	const kind = body.kind === "practice" ? ("practice" as const) : undefined;
	let permission = classroomDesktop() ? await defaultCoursePermission().catch(() => "read-only" as const) : undefined;
	const draft = permission && body.workspace || undefined;
	if (draft?.permission !== undefined) {
		if (!isAccess(draft.permission) || (draft.permission === "danger-full-access" && draft.confirmed !== true) ||
			!(await desktopClassroom().permissions()).options.some(p => p.value === draft.permission))
			return Response.json({ error: "请确认本课权限。" }, { status: 400 });
		permission = draft.permission;
	}
	if (draft?.space !== undefined && draft.space !== null && !courses.read().spaces.some(s => s.id === draft.space))
		return Response.json({ error: "所选工作区不可用。" }, { status: 409 });
	let retestBatch: RetestBatch | undefined;
	let figures: ReturnType<typeof retestAttachmentImages> = [];
	if (body.retestBatch !== undefined) {
		if (!permission || !desktopAPIAuthorized(req.headers) || req.headers.get("x-lh-workspace") !== "1")
			return Response.json({ error: "仅限学习版桌面窗口。" }, { status: 403 });
		if (!kind || draft?.mode !== "learn" || (draft.space !== null && typeof draft.space !== "string") || body.graphContext !== undefined)
			return Response.json({ error: "复测练习参数无效。" }, { status: 400 });
		try {
			const space = draft.space ?? undefined;
			retestBatch = await prepareRetestBatch(courses, stores.chatStore, body.retestBatch, space, req.signal);
			req.signal.throwIfAborted();
			// Resolving the figures rechecks all selected originals. A concurrent
			// revision must fail before a new practice appears in the sidebar.
			figures = retestAttachmentImages(courses, stores.chatStore, retestBatch, space);
		} catch (e) {
			return e instanceof CourseError ? Response.json({ error: e.message }, { status: e.status })
				: Response.json({ error: "未能创建复测练习，请重试。" }, { status: 503 });
		}
	}
	const chat = createChat(titleFromPrompt(title || "Untitled session"), kind);
	if (figures.length) {
		// Keep the store's per-image identity checks. Roll back only our own
		// new, empty practice and the images already copied into it.
		const expected = { ...chat };
		try {
			for (const { snapshotId, image } of figures) {
				stores.chatStore.saveImageSnapshot(chat.id, snapshotId, image);
				(expected.imageSnapshots ??= {})[snapshotId] = image;
			}
		} catch {
			if (expected.kind === "practice" && !expected.messages.length && isDeepStrictEqual(stores.chatStore.getChat(chat.id), expected))
				stores.chatStore.deleteChat(chat.id);
			return Response.json({ error: "未能创建复测练习，请重试。" }, { status: 503 });
		}
	}
	if (permission) {
		courses.birth(chat.id, permission, undefined, {
			mode: isDshMode(draft?.mode) ? draft.mode : undefined,
			space: typeof draft?.space === "string" || draft?.space === null ? draft.space : undefined,
			retestBatch,
		});
		notifyCourseChange();
	}
	// PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
	// thinking level from birth — stamped verbatim from the STRONG slot,
	// the new-session default. From here the strong slot never reaches
	// this session again: in-session picks write the session's own record
	// (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
	// boot) → no stamp; the turn gate's 503 models_not_configured envelope
	// refuses honestly until the setup flow fills the slot.
	const strong = readSettingsRecord()?.models?.strong;
	if (strong?.model) {
		stores.chatStore.saveSettings(chat.id, {
			model: { provider: strong.model.provider, id: strong.model.id },
			thinkingLevel: strong.thinkingLevel,
		});
	}
	// The session's map context (owner, 2026-10-04): the picked
	// propositions ride the CREATION — message[0] is a graph-context
	// marker (a separate custom message BEFORE the learner's first user
	// message), carrying the picks plus the reasoning chains among them.
	// The picks carry their own name/statement (what the learner saw at
	// pick time); the chains derive from the CURRENT graph snapshot.
	const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)?.propositions;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks
				.filter(
						(p): p is GraphContextPick =>
							typeof p === "object" &&
							p !== null &&
							typeof (p as GraphContextPick).id === "string" &&
							typeof (p as GraphContextPick).name === "string" &&
							typeof (p as GraphContextPick).statement === "string",
					)
					.slice(0, MAX_GRAPH_CONTEXT_PICKS)
			: [];
	if (picks.length > 0) {
		const byId = new Map(stores.graphStore.readNodes().map((n) => [n.id, n]));
		const pickedNodes = picks.map((p) => byId.get(p.id)).filter((n) => n !== undefined);
		const chainLines = chainsForSelection(pickedNodes, stores.graphStore.readChains()).map((c) =>
			formatChainLine(c, Object.fromEntries(byId)),
		);
		stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, chainLines)]);
	}
	return Response.json({ id: chat.id, title: chat.title });
}
