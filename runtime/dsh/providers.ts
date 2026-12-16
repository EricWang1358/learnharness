import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-settings-controller";
import type {} from "@deepseek-ai/dsh-deepseek-account";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-skill";
import type { SettingsPathOpView } from "@deepseek-ai/dsh-settings/types";
import type { JsonValue } from "@deepseek-ai/dsh-util-values";
import type { DshAdminEdit, DshPanel, DshProviderEdit, DshProviderRow } from "../../src/core/contracts/dsh-classroom.ts";
import { desktopLibrary, libraryAction } from "./desktop-library.ts";
import { importDesktop } from "./desktop-import.ts";

const pi = "llm-pi-ai";
const official = "deepseek-official";
const account = "deepseek-account";
const ownRef = (id: string) => "LH_DSH_" + Buffer.from(id).toString("hex").toUpperCase() + "_API_KEY";
const activeWrites = new WeakSet<Context>();
type NativeModel = { id: string; input?: string[] } & Record<string, JsonValue>;

async function directory(ctx: Context) {
	const settings = ctx.settingsController.describe().namespaces;
	const registered = new Set(ctx.llm.listProviders().map(p => p.id));
	const rows = [];
	for (const p of ctx.llm.listConfigurableProviders()) {
		if (![official, account].includes(p.provider) && p.settingsNs !== pi) continue;
		const ns = settings.find(s => s.ns === p.settingsNs);
		if (!ns) continue;
		let value: unknown = ns.value;
		for (const key of p.settingsPath) value = value && typeof value === "object" ? Reflect.get(value, key) : undefined;
		const ref: unknown = value && typeof value === "object" ? Reflect.get(value, "apiKeyEnv") : undefined;
		const active = registered.has(p.provider);
		const status = typeof ref === "string" && ref ? (await ctx.credentialsController.describe([ref]))[ref] : undefined;
		const profile = value && typeof value === "object" ? value as Record<string, unknown> : {};
		const named = typeof profile.displayName === "string" ? profile.displayName : "";
		const row: DshProviderRow = {
			id: p.provider, name: named || p.displayName || p.provider, active,
			configured: !!status?.configured,
			source: p.provider === account ? "account" : status?.source === "env" ? "environment" : status?.configured ? "stored" : "none",
			revision: ns.revision, custom: p.settingsNs === pi && active && typeof profile.api === "string" && Array.isArray(profile.models),
		};
		const models = row.custom ? profile.models as NativeModel[] : [];
		if (row.custom) {
			try { row.baseURL = endpoint(String(profile.baseURL)); } catch { row.custom = false; }
			row.api = String(profile.api);
			row.models = models.map(m => m.id);
			row.vision = models.some(m => m.input?.includes("image"));
		}
		rows.push({ row, ref, namespace: ns.ns, models });
	}
	return rows;
}

function endpoint(raw: string) {
	const url = new URL(raw);
	if (url.username || url.password || url.search || url.hash ||
		(url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
		throw new Error("Invalid provider URL");
	}
	return url.href.replace(/\/+$/, "");
}

// Keep key references and raw settings inside the worker. Only registered
// provider IDs, never client-provided config paths, can address a saved key.
async function panel(ctx: Context, action: DshProviderEdit["action"]): Promise<DshPanel> {
	const client = { locale: "zh-CN", version: "0.3.0-rc.1", timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 };
	const acc = ctx.deepseekAccount;
	if (action === "open") await ctx.settingsController.openSettingsDocument(AbortSignal.timeout(10000));
	if (action === "signin") await acc.startSignIn(client, ctx.webServer.getOrigin(), "desktop");
	if (action === "signout") {
		if (acc.hasRunningAccountTasks()) throw new Error();
		await acc.signOut(client);
	}
	if (action === "cancel") {
		const pending = (await acc.getState()).attempt;
		if (pending) await acc.cancelSignIn(pending.id);
	}
	const state = await acc.getState();
	const accountView: DshPanel["account"] = { signedIn: state.status === "credential-stored", phase: state.attempt?.phase };
	if (state.attempt?.phase === "waiting-browser" && state.attempt.authorizeUrl?.startsWith("https://")) accountView.url = state.attempt.authorizeUrl;
	if (action === "balance" && accountView.signedIn) {
		const wallet = await acc.getBalance(client);
		accountView.balance = wallet?.status === "ready" ? wallet.value.map(w => w.currency + " " + w.balance).join(" · ") : "查询失败";
	}
	const rows = (await directory(ctx)).map(item => item.row);
	const revision = ctx.settingsController.describe().namespaces.find(ns => ns.ns === pi)?.revision ?? 0;
	return { rows, revision, ...await desktopLibrary(ctx), account: accountView };
}

export async function providerSettings(ctx: Context, edit: DshProviderEdit): Promise<DshPanel> {
	if (!("provider" in edit) && ["list", "open", "signin", "signout", "balance", "cancel"].includes(edit.action)) return panel(ctx, edit.action);
	if (activeWrites.has(ctx)) throw new Error("Provider edit in progress");
	activeWrites.add(ctx);
	try {
		if (!("provider" in edit)) {
			const extra = edit.action === "import-preview" || edit.action === "import-selected"
				? await importDesktop(ctx, edit, (await directory(ctx)).map(p => p.row), ownRef)
				: await libraryAction(ctx, edit as DshAdminEdit);
			return { ...await panel(ctx, edit.action), ...extra };
		}
		const id = edit.provider;
		if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id) || id === account || Object.hasOwn(Object.prototype, id)) throw new Error();
		const providers = await directory(ctx);
		const found = providers.find(item => item.row.id === id);
		if (found && (found.row.revision !== edit.revision || (found.row.source === "environment" && edit.action !== "remove"))) throw new Error();
		const ref = found?.ref;
		if (edit.action === "remove") {
			if (!found?.row.active || found.namespace !== pi) throw new Error();
			await ctx.settingsController.mutate(pi, [{ op: "unset", path: ["providers", id] }], edit.revision);
			if (ref === ownRef(id) && found.row.source === "stored") await ctx.credentialsController.unset(ownRef(id));
		} else if (edit.action === "clear") {
			if (typeof ref !== "string" || found?.row.source !== "stored") throw new Error();
			await ctx.credentialsController.unset(ref);
		} else if ("key" in edit) {
			if (typeof edit.key !== "string" || edit.key.trim().length > 4096 || /[\r\n\0]/.test(edit.key)) throw new Error();
			const key = edit.key.trim();
			if (!key && edit.action === "save") throw new Error();
			if (edit.action === "add" || edit.action === "edit") {
				if (edit.action === "add" ? found || ctx.llm.listProviders().some(p => p.id === id) : !found?.row.custom) throw new Error();
				if (!["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"].includes(edit.api) ||
					typeof edit.name !== "string" || edit.name.length > 100 || !Array.isArray(edit.models) ||
					!edit.models.length || edit.models.length > 64 || edit.models.some(m => typeof m !== "string" || !/^[^\s\x00-\x1f]{1,160}$/.test(m))) throw new Error();
				const baseURL = endpoint(edit.baseURL);
				if (found?.row.configured && found.row.baseURL !== baseURL && !key) throw new Error();
				const sameEndpoint = found?.row.baseURL === baseURL;
				const displayName = edit.name.trim() || id;
				const ids = [...new Set(edit.models)];
				const input = edit.vision ? ["text", "image"] : ["text"];
				const path = ["providers", id];
				// Native DSH can specify per-model limits, reasoning, input and
				// compatibility. The classroom form owns only its visible fields.
				if (found && sameEndpoint) {
					// Only the route's own saved binding may be replaced here.
					const nativeRef = id.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_API_KEY";
					if (key && ref && ref !== ownRef(id) && ref !== nativeRef) throw new Error();
					const ops: SettingsPathOpView[] = [];
					if (displayName !== found.row.name) ops.push({ op: "set", path: [...path, "displayName"], value: displayName });
					if (edit.api !== found.row.api) ops.push({ op: "set", path: [...path, "api"], value: edit.api });
					if (key && !ref) ops.push({ op: "set", path: [...path, "apiKeyEnv"], value: ownRef(id) });
					if (edit.vision !== found.row.vision || ids.length !== found.models.length || ids.some((v, i) => v !== found.models[i]?.id)) {
						const old = new Map(found.models.map(m => [m.id, m]));
						const models = ids.map(id => {
							const model = old.get(id);
							return model && edit.vision === found.row.vision ? model : { ...model, id, input };
						});
						ops.push({ op: "set", path: [...path, "models"], value: models });
					}
					if (ops.length) await ctx.settingsController.mutate(pi, ops, edit.revision);
				} else {
					// A different endpoint gets a fresh profile, never the former
					// provider's custom headers or other endpoint-specific settings.
					if (ref && ref !== ownRef(id)) throw new Error();
					const profile = { api: edit.api, displayName, baseURL, ...(key && { apiKeyEnv: ownRef(id) }),
						models: ids.map(id => ({ id, input })) };
					await ctx.settingsController.mutate(pi, [{ op: "set", path, value: profile }], edit.revision);
				}
			} else if (edit.action === "save" && found) {
				if (!ref && found.namespace === pi) {
					const path = ["providers", id];
					await ctx.settingsController.mutate(pi, [found.row.active
						? { op: "set", path: [...path, "apiKeyEnv"], value: ownRef(id) }
						: { op: "set", path, value: { apiKeyEnv: ownRef(id) } }], edit.revision);
				} else if (!ref) throw new Error();
			} else throw new Error();
			if (key) await ctx.credentialsController.set(typeof ref === "string" && ref ? ref : ownRef(id), key);
		}
		return panel(ctx, edit.action);
	} finally {
		activeWrites.delete(ctx);
	}
}
