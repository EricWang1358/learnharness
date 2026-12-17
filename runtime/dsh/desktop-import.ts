import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseDocument, visit } from "yaml";
import type { Context } from "@deepseek-ai/cordis";
import type { JsonValue } from "@deepseek-ai/dsh-util-values";
import { parseCredentialsDocument } from "@deepseek-ai/dsh-credentials-local";
import { entryListProblem } from "@deepseek-ai/dsh-agent-preset-registry";
import { createPreset, digest } from "./desktop-library.ts";
import type { DshAdminEdit, DshImportRow, DshPanel, DshProviderRow } from "../../src/core/contracts/dsh-classroom.ts";

type Row = Record<string, unknown>;
type Existing = { row: DshProviderRow; ref: unknown; namespace: string; baseURL?: unknown };
type Candidate = { row: DshImportRow; value: Row; existing?: Existing };
const official = "deepseek-official";
const agentPreset = "@deepseek-ai/dsh-agent-preset";
const builtin = new Set(["standard", "chat", "ptc", "minimal", "cordis"]);
const object = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const idOk = (s: unknown): s is string => typeof s === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(s) && !Object.hasOwn(Object.prototype, s);
const invalid = () => new Error("The local DSH configuration could not be imported.");

// Never boot an external profile, evaluate its expressions, load its
// plugins or accept a renderer-specified path. Scan only after a user click.
async function sourceFile(path: string, optional = true) {
	try {
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1 || info.size > 2_097_152 || await realpath(path) !== path) throw invalid();
		return await readFile(path, "utf8");
	} catch (error) {
		if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw invalid();
	}
}

function literal(value: unknown, depth = 0): boolean {
	if (depth > 22) return false;
	if (value === null || typeof value === "boolean" || Number.isFinite(value)) return true;
	if (typeof value === "string") return !value.includes("\u0000");
	if (Array.isArray(value)) return value.every(item => literal(item, depth + 1));
	return object(value) && Object.entries(value).every(([key, v]) =>
		!/^(?:__|constructor$|prototype$|apiKey$|secret$|password$|accessToken$|token$|headers$|authorization$)/i.test(key) &&
		literal(v, depth + 1));
}

function parsePatch(text: string) {
	if (!text.trim()) return [];
	const doc = parseDocument(text, { schema: "core", logLevel: "silent" });
	if (doc.errors.length) throw invalid();
	// Allow the stock platform switches as inert booleans. Any other
	// tagged value makes only the containing candidate unavailable.
	visit(doc, {
		Node(_key, node) {
			if (!node.tag) return;
			if (node.tag === "tag:yaml.org,2002:js" && "value" in node) {
				const expr = node.value;
				if (expr === "process.platform === 'win32'" || expr === "process.platform !== 'win32'") {
					return doc.createNode((process.platform === "win32") === expr.includes("==="));
				}
			}
			return doc.createNode("\u0000");
		},
	});
	const rows: unknown = doc.toJS({ maxAliasCount: 0 });
	if (!Array.isArray(rows)) throw invalid();
	return rows.filter(object);
}

function extract(rows: Row[]) {
	const providers = new Map<string, Row>();
	const presets = new Map<string, Row>();
	const entries = new Map<string, Row>();
	for (const row of rows) {
		if (Array.isArray(row.insert)) for (const r of row.insert) {
			if (object(r) && typeof r.id === "string") entries.set(r.id, r);
		}
		if (typeof row.id === "string") entries.set(row.id, { ...entries.get(row.id), ...row });
	}
	for (const [id, row] of entries) {
		if (!object(row.config) || row.disabled === true) continue;
		const cfg = row.config;
		if (id === "llm-pi-ai" && object(cfg.providers)) {
			for (const [key, value] of Object.entries(cfg.providers)) if (idOk(key) && object(value)) providers.set(key, value);
		} else if (row.name === "@deepseek-ai/dsh-llm-pi-ai/provider" && idOk(cfg.provider)) {
			const { provider, ...profile } = cfg;
			providers.set(provider, profile);
		} else if (row.name === agentPreset || id.startsWith("preset-")) {
			const source = cfg.id ?? id.slice(7);
			if (idOk(source)) presets.set(builtin.has(source) ? "desktop-" + source : source, cfg);
		}
	}
	return { providers, presets };
}

function permittedPlugins(ctx: Context) {
	const installed = new Set<string>();
	function collect(rows: unknown) {
		if (!Array.isArray(rows)) return;
		for (const row of rows) {
			if (row.name === "cordis:group") collect(row.config);
			else if (typeof row.name === "string" && row.name.startsWith("@deepseek-ai/dsh-")) installed.add(row.name);
		}
	}
	for (const row of ctx.configEditor.configuration()) {
		if (row.entry.options.name === agentPreset && builtin.has(String(row.inherited.id))) collect(row.inherited.plugins);
	}
	function valid(rows: unknown): boolean {
		return Array.isArray(rows) && rows.length <= 128 && rows.every(row => object(row) &&
			typeof row.name === "string" && (row.name === "cordis:group" ? row.group === true && valid(row.config) :
				!row.group && installed.has(row.name)) &&
			Object.keys(row).every(k => ["id", "name", "disabled", "config", "group", "isolate"].includes(k)));
	}
	return valid;
}

function providerDetail(value: Row): string | undefined {
	const url = value.baseURL;
	if (url !== undefined) {
		if (typeof url !== "string") return;
		const endpoint = URL.parse(url);
		if (!endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
			(endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)))) return;
	}
	const models = Array.isArray(value.models) ? value.models.map(m => object(m) ? m.id : "") : [];
	if (!literal(value) || models.some(m => typeof m !== "string" || !m || m.length > 160) ||
		(value.apiKeyEnv && (typeof value.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value.apiKeyEnv)))) return;
	return [url || "默认服务地址", value.api, ...models].filter(Boolean).join(" · ").slice(0, 1500);
}

async function candidates(ctx: Context, home: string, existing: Existing[]) {
	const rows = [];
	for (const part of ["profiles/desktop", ""]) rows.push(...parsePatch(await sourceFile(join(home, part, "cordis.patch.yml"))));
	const { presets, providers } = extract(rows);
	const results: Candidate[] = [];
	const canUse = permittedPlugins(ctx);
	const installed = new Set((await ctx.agentPresets.remoteExportList()).presets.map(p => p.id));
	if ((await lstat(join(home, ".credentials.yaml")).catch(() => undefined))?.isFile()) {
		providers.set(official, { displayName: "DeepSeek API", apiKeyEnv: "DEEPSEEK_API_KEY" });
	}
	for (const [id, value] of providers) {
		const current = existing.find(r => r.row.id === id);
		const own = current?.row;
		const details = providerDetail(value);
		const update = !!own && (own.configured || (own.active && id !== official));
		// Compare the actual settings even for built-in routes without model metadata.
		const endpoint = (url: unknown) => typeof url === "string" ? URL.parse(url)?.href.replace(/\/+$/, "") : undefined;
		const changed = update && id !== official && (endpoint(current?.baseURL) !== endpoint(value.baseURL) ||
			(current?.baseURL != null && !endpoint(current.baseURL)));
		const unavailable = !details || id === "deepseek-account" || (current && id !== official && current.namespace !== "llm-pi-ai")
			? "不支持的配置" : own?.source === "environment" ? "已使用环境变量中的密钥"
			: changed && own?.configured ? "服务地址不同，请先在提供商设置中确认新地址和密钥。" : undefined;
		const label = typeof value.displayName === "string" ? value.displayName : id;
		// Bind an update to the previewed destination as well as the source.
		const token = digest(["provider", id, value, update ? [own.revision, own.source, current?.ref] : null]);
		results.push({ row: { token, id, kind: "provider", label, details: details ?? "", unavailable, update,
			keyRef: !unavailable && typeof value.apiKeyEnv === "string" ? value.apiKeyEnv : undefined }, value, existing: current });
	}
	for (const [id, value] of presets) {
		const plugins = value.plugins;
		const valid = literal(value) && canUse(plugins) && !entryListProblem(plugins);
		const unavailable = installed.has(id) ? "已存在" : !valid ? "包含外部插件或动态配置" : undefined;
		const label = typeof value.name === "string" ? value.name : id;
		results.push({ row: { token: digest(["preset", id, value]), id, kind: "preset", label, details: id, unavailable }, value });
	}
	return results;
}

export async function importDesktop(ctx: Context, edit: Extract<DshAdminEdit, { action: "import-preview" | "import-selected" }>,
	existing: Existing[], ownRef: (id: string) => string): Promise<Partial<DshPanel>> {
	const home = resolve(process.env.LH_DSH_IMPORT_HOME || join(homedir(), ".dsh"));
	if (!isAbsolute(home) || !process.env.DSH_HOME || home === resolve(process.env.DSH_HOME)) throw invalid();
	const items = await candidates(ctx, home, existing);
	if (edit.action === "import-preview") return { imports: items.map(item => item.row) };
	if (!Array.isArray(edit.rows) || !edit.rows.length || edit.rows.length > 64 ||
		edit.rows.some(e => !e || typeof e.token !== "string" || typeof e.withKey !== "boolean") ||
		new Set(edit.rows.map(r => r.token)).size !== edit.rows.length) throw invalid();
	const importResult: NonNullable<DshPanel["importResult"]> = { added: 0, skipped: 0, keys: 0 };
	for (const selection of edit.rows) {
		const candidate = items.find(item => item.row.token === selection.token);
		if (!candidate || candidate.row.unavailable) { importResult.skipped++; continue; }
		const { row: { id, kind, keyRef, update }, value, existing: current } = candidate;
		try {
			if (kind === "preset") {
				await createPreset(ctx, id, {
					...(typeof value.name === "string" && { name: value.name }),
					...(typeof value.description === "string" && { description: value.description }),
					plugins: value.plugins,
				});
			} else {
				let key: string | undefined;
				if (selection.withKey) {
					if (!keyRef) throw invalid();
					const file = join(home, ".credentials.yaml");
					const raw = await sourceFile(file);
					if (raw) key = parseCredentialsDocument(raw, file).refs.get(keyRef);
					if (!key?.trim()) throw invalid();
				}
				const target = id === official ? "DEEPSEEK_API_KEY" : ownRef(id);
				const status = (await ctx.credentialsController.describe([target]))[target];
				if (status?.source === "env" || (status?.configured && !update)) throw invalid();
				if (update && id !== official && status?.configured && current?.ref !== target) throw invalid();
				if (id !== official) {
					const ns = ctx.settingsController.describe().namespaces.find(n => n.ns === "llm-pi-ai");
					if (!ns || (!update && ctx.llm.listProviders().some(p => p.id === id))) throw invalid();
					const profile = { ...value };
					delete profile.apiKeyEnv;
					// Keep the local binding by default. A selected replacement gets a private per-provider ref.
					if (!key && update && typeof current?.ref === "string" && current.row.configured) profile.apiKeyEnv = current.ref;
					else if (keyRef || key) profile.apiKeyEnv = target;
					await ctx.settingsController.mutate(ns.ns, [{ op: "set", path: ["providers", id], value: profile as JsonValue }], ns.revision);
				} else if (!key) throw invalid();
				if (key) {
					await ctx.credentialsController.set(target, key);
					importResult.keys++;
				}
			}
			if (update) importResult.updated = (importResult.updated ?? 0) + 1;
			else importResult.added++;
		} catch { importResult.skipped++; }
	}
	return { importResult };
}
