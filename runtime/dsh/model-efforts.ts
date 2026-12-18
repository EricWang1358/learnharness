import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import type { ConfigEditor } from "@deepseek-ai/dsh-config-editor";
import { createVolatile, isVolatile, updateVolatile } from "@deepseek-ai/cosmokit";
import { credentialRef, normalizeApiKey } from "@deepseek-ai/dsh-credentials";
import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import type { Config } from "@deepseek-ai/dsh-llm-pi-ai";
import type { KvUnit } from "@deepseek-ai/dsh-storage";
import { builtinProviders, getBuiltinModels, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import type { DshProviderModel } from "../../src/core/contracts/dsh-classroom.ts";

type Offer = NonNullable<DshProviderModel["reasoningOffer"]>;
type Efforts = Offer["efforts"];
type Profiles = ReturnType<Config["providers"]["get"]>;
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const openAI = (api: string) => api === "openai-completions" || api === "openai-responses";
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const level = (s: unknown) => s === "none" ? "off" : levels.find(l => l === s);

// Catalog matches are exact model IDs. OpenAI Chat and Responses share the
// effort vocabulary, but Codex, Azure and router-specific aliases do not.
let catalog: Map<string, Efforts> | undefined;
export function catalogEfforts(api: string, id: string) {
	const family = (protocol: string) => openAI(protocol) ? "openai" : protocol;
	if (!catalog) {
		catalog = new Map();
		for (const { id: provider } of builtinProviders()) {
			for (const model of getBuiltinModels(provider as BuiltinProvider)) {
				const key = family(model.api) + "\0" + model.id;
				const map: Record<string, string | null> = {};
				// Never manufacture an effort list from a boolean reasoning flag.
				if (model.reasoning && model.thinkingLevelMap) for (const l of levels) {
					const wire = model.thinkingLevelMap[l];
					if (typeof wire !== "string") continue;
					if (model.api === "google-generative-ai" && (l === "off" || l === "max" || l !== wire)) continue;
					if (wire !== l && model.thinkingLevelMap[wire as typeof l] === wire) continue;
					map[l] = wire;
				}
				const next = Object.keys(map).some(l => l !== "off") ? map : false;
				if (!catalog.has(key)) catalog.set(key, next);
				else if (!isDeepStrictEqual(catalog.get(key), next)) catalog.set(key, false);
			}
		}
	}
	return catalog.get(family(api) + "\0" + id) || undefined;
}

// Provider metadata is untrusted. Only the supported effort vocabulary can
// be copied from discovery; arbitrary descriptions, headers and IDs stay out.
export function declaredEfforts(row: Record<string, unknown>): Efforts | undefined {
	const nested = object(row.reasoning) ? row.reasoning : {};
	if (row.reasoning === false || row.supports_reasoning === false || nested.enabled === false) return false;
	const raw = row.supported_reasoning_efforts ?? row.reasoning_efforts ?? row.reasoningEfforts ??
		row.supported_reasoning_levels ?? row.reasoning_levels ?? nested.efforts ?? nested.levels;
	if (raw === false) return false;
	if (!object(raw) && !Array.isArray(raw)) return;
	const entries = Array.isArray(raw) ? raw.map(item => {
		const token = object(item) ? item.effort ?? item.id ?? item.value : item;
		return [token, token] as const;
	}) : Object.entries(raw);
	const map: Record<string, string | null> = {};
	for (const [key, value] of entries) {
		const l = level(key);
		if (!l) continue;
		if (l === "off" && value === null) map[l] = null;
		else if (value === true) map[l] = l;
		else if (typeof value === "string" && level(value)) map[l] = value;
	}
	if (!Object.keys(map).some(l => l !== "off")) return false;
	return Object.fromEntries(levels.filter(l => Object.hasOwn(map, l)).map(l => [l, map[l]!]));
}

const cacheKey = (api: string, url: string) => createHash("sha256").update(api + "\0" + url.replace(/\/+$/, "")).digest("hex");
type State = { store?: KvUnit; rows: Map<string, unknown>; profiles?: Profiles; active?: Profiles };
const sessions = new WeakMap<Context, State>();

// Native DSH resolves an explicit model switch before the route default.
export function effortDisabled(modelCompat: unknown, routeCompat: unknown) {
	const supported = (compat: unknown) => object(compat) ? compat.supportsReasoningEffort : undefined;
	return (supported(modelCompat) ?? supported(routeCompat)) === false;
}

export function offerFor(ctx: Context, provider: string, api: string, url: string, id: string): Offer | undefined {
	const row = sessions.get(ctx)?.rows.get(provider);
	if (object(row) && row.scope === cacheKey(api, url) && object(row.models) && Object.hasOwn(row.models, id)) {
		const efforts = declaredEfforts({ reasoningEfforts: row.models[id] });
		if (efforts !== undefined) return { source: "provider", efforts };
	}
	const efforts = catalogEfforts(api, id);
	if (efforts) return { source: "catalog", efforts };
}

/** DSH looks up a declared route by provider ID, so custom routes cannot
 * inherit the same model on another provider. Supply missing efforts to
 * the adapter's in-memory snapshot only. Never persist inferred overrides,
 * touch the underlying settings document or replace an in-flight call. */
export function syncEfforts(ctx: Context, force = false) {
	const state = sessions.get(ctx);
	if (!state) return;
	const editor: ConfigEditor | undefined = ctx.get("configEditor");
	const entry = editor?.entries().find(r => r.options.id === "llm-pi-ai");
	if (entry?.options.name !== "@deepseek-ai/dsh-llm-pi-ai") return;
	const ref = (entry.fiber?.effectiveConfig as Config | undefined)?.providers;
	if (!isVolatile(ref)) return;
	const current = ref.get();
	if (!force && current === state.active) return;
	const original = current === state.active && state.profiles ? state.profiles : current;
	const profiles = { ...original };
	let changed = false;
	for (const [provider, route] of Object.entries(original)) {
		const { api, baseURL, models } = route;
		if (!api || !baseURL || !models?.length) continue;
		const next = models.map(model => {
			if (model.reasoningEfforts !== undefined || effortDisabled(model.compat, route.compat)) return model;
			const hint = offerFor(ctx, provider, api, baseURL, model.id);
			if (!hint) return model;
			changed = true;
			return { ...model, reasoningEfforts: hint.efforts };
		});
		profiles[provider] = { ...route, models: next };
	}
	if (changed || original !== current) updateVolatile(ref, createVolatile(profiles));
	state.profiles = original;
	state.active = ref.get();
}

// Read the user-owned snapshot when rendering or editing a route. Saving an
// unrelated setting must not accidentally convert a fallback into a manual map.
export function nativeModels(ctx: Context, provider: string) {
	return sessions.get(ctx)?.profiles?.[provider]?.models;
}

// DSH's OpenAI discovery projection drops effort metadata. Read the same
// bounded listing once, only for these custom protocols. Route credentials
// and headers are resolved in the worker for the already-verified URL only.
export async function discoverOpenAI(ctx: Context, baseURL: string, key: string, sameRoute?: string) {
	const profile = sameRoute ? sessions.get(ctx)?.profiles?.[sameRoute] : undefined;
	if (sameRoute && (!profile?.baseURL || new URL(profile.baseURL).href.replace(/\/+$/, "") !== baseURL)) throw new Error();
	const headers = new Headers(profile?.headers);
	headers.set("accept", "application/json");
	if (!key && profile?.apiKeyEnv) {
		const stored = await ctx.credentials.resolve(credentialRef(profile.apiKeyEnv));
		if (!stored) throw new Error();
		key = stored.value;
	}
	if (key) {
		const normalized = normalizeApiKey(key);
		if (!normalized.ok) throw new Error();
		headers.set("authorization", "Bearer " + normalized.value);
	}
	for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);
	const response = await fetch(baseURL + "/models", { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
	const limit = 4 * 1024 * 1024;
	if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
		await response.body?.cancel();
		throw new Error();
	}
	const reader = response.body.getReader(), chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new Error();
			chunks.push(value);
		}
	} finally { await reader.cancel().catch(() => {}); }
	const listing: unknown = JSON.parse(Buffer.concat(chunks, total).toString());
	if (!object(listing)) throw new Error();
	const rows: [string, unknown][] | undefined = Array.isArray(listing.data)
		? listing.data.map(v => ["", v]) : object(listing.models) ? Object.entries(listing.models) : undefined;
	if (!rows) throw new Error();
	const capacity = (...values: unknown[]) => values.find((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
	const result: DshProviderModel[] = [];
	for (const [alias, raw] of rows) {
		if (!object(raw)) continue;
		const id = alias || raw.id;
		if (typeof id !== "string" || !id) continue;
		const name = [raw.name, raw.display_name, raw.displayName].find((v): v is string => typeof v === "string" && !!v) ?? id;
		const bounds = object(raw.limit) ? raw.limit : {}, top = object(raw.top_provider) ? raw.top_provider : {};
		const efforts = declaredEfforts(raw);
		result.push({ id, name: name.slice(0, 256),
			contextWindow: capacity(raw.contextWindow, raw.context_window, raw.context_length, raw.max_input_tokens, bounds.context),
			maxTokens: capacity(raw.maxOutputTokens, raw.max_output_tokens, raw.maxTokens, raw.max_tokens, bounds.output, top.max_completion_tokens),
			...efforts !== undefined && { reasoningOffer: { source: "provider", efforts } },
		});
	}
	return result;
}

export async function initEfforts(ctx: Context) {
	const state: State = { rows: new Map() };
	sessions.set(ctx, state);
	try {
		state.store = await ctx.storage.backend.get("json").kv?.open({
			name: "learnharness_efforts", version: 1, tables: ["providers"], hasGlobal: false,
		});
		if (state.store) state.rows = new Map(Object.entries((await state.store.loadAll()).tables.providers ?? {}));
	} catch {
		// An unavailable metadata cache must not prevent opening existing courses.
		ctx.logger.warn("LearnHarness provider metadata is unavailable");
	}
	syncEfforts(ctx);
	ctx.on("app-boot/config-reload", () => syncEfforts(ctx));
}

export async function saveOffers(ctx: Context, provider: string, api?: string, url?: string, details?: DshProviderModel[]) {
	const state = sessions.get(ctx);
	if (!state) return;
	const models: Record<string, Efforts> = Object.create(null);
	for (const m of details ?? []) {
		if (!openAI(api ?? "") || m.reasoningOffer?.source !== "provider") continue;
		const efforts = declaredEfforts({ reasoningEfforts: m.reasoningOffer.efforts });
		if (efforts !== undefined) models[m.id] = efforts;
	}
	if (api && url && Object.keys(models).length) {
		const value = { scope: cacheKey(api, url), models };
		await state.store?.putRecord("providers", provider, value);
		state.rows.set(provider, value);
	} else if (state.rows.has(provider)) {
		await state.store?.deleteRecord("providers", provider);
		state.rows.delete(provider);
	}
	syncEfforts(ctx, true);
}
