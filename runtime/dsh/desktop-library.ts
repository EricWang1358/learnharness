import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { isSkillName } from "@deepseek-ai/dsh-skill";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import type {} from "@deepseek-ai/dsh-config-editor";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-tool-subagent/model-selection-settings";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { subagentLimits } from "./workspace.ts";
import type { DshAdminEdit, DshPanel } from "../../src/core/contracts/dsh-classroom.ts";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const prefix = "lh-preset-";
const agentPreset = "@deepseek-ai/dsh-agent-preset";
const persona = "@deepseek-ai/dsh-persona";
const shipped = new Set(["standard", "chat", "cordis", "ptc", "minimal"]);
const invalid = () => new Error("DSH library item is invalid or changed");
const identifier = (s: string) => typeof s === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(s) && !Object.hasOwn(Object.prototype, s);
const localName = (s: string) => identifier(s) && isSkillName(s) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(s);
type Config = Record<string, unknown>;

function presetConfig(ctx: Context, id: string) {
	if (!identifier(id)) throw invalid();
	const row = ctx.configEditor.configuration().find(r => r.entry.options.name === agentPreset &&
		r.entry.options.id === (shipped.has(id) ? "preset-" + id : prefix + id));
	if (!row || row.inherited.id !== id) throw invalid();
	const config: Config = { ...row.inherited, ...row.override };
	const plugins = config.plugins;
	if (!Array.isArray(plugins)) throw invalid();
	const p = plugins.find(item => item.name === persona);
	return { ...row, config, plugins, prompt: String(p?.config?.prefix ?? ""), version: digest(config) };
}

export async function createPreset(ctx: Context, id: string, config: Config) {
	if (!identifier(id) || shipped.has(id) || (await ctx.agentPresets.remoteExportList()).presets.some(p => p.id === id)) throw invalid();
	await ctx.configEditor.insert({ id: prefix + id, name: agentPreset, config: { ...config, id } });
}

async function presetAction(ctx: Context, edit: Extract<DshAdminEdit, { id: string }>): Promise<Partial<DshPanel>> {
	if (!identifier(edit.id)) throw invalid();
	if (edit.action === "preset-default") {
		await ctx.agentPresets.resolve(edit.id);
		const ns = ctx.settingsController.describe().namespaces.find(s => s.ns === "agent-preset-registry");
		if (!ns) throw invalid();
		await ctx.settingsController.mutate(ns.ns, [{ op: "set", path: ["selectedDefault"], value: edit.id }], ns.revision);
		return {};
	}
	if (edit.action === "preset-save" && edit.base !== undefined) {
		if (!shipped.has(edit.base)) throw invalid();
		const template = presetConfig(ctx, edit.base);
		await createPreset(ctx, edit.id, compose(template.config, edit.name, edit.prompt));
		return {};
	}
	const item = presetConfig(ctx, edit.id);
	if (edit.action === "preset-view") return { preset: { id: edit.id, prompt: item.prompt, version: item.version } };
	if (!item.inserted || shipped.has(edit.id) || !("version" in edit) || item.version !== edit.version) throw invalid();
	if (edit.action === "preset-delete") {
		if (ctx.agentPresets.defaultId === edit.id) throw invalid();
		await ctx.configEditor.remove(item.entry);
	} else if (edit.action === "preset-save") {
		await ctx.configEditor.edit(item.entry, current => {
			if (digest(current) !== edit.version) throw invalid();
			return compose(current, edit.name, edit.prompt);
		});
	}
	return {};
}

function compose(base: Config, name: string, prompt: string) {
	if (typeof name !== "string" || !name.trim() || name.length > 100 || typeof prompt !== "string" ||
		!prompt.trim() || prompt.length > 6000 || !Array.isArray(base.plugins)) throw invalid();
	const plugins = [...base.plugins];
	const index = plugins.findIndex(p => p.name === persona);
	if (index < 0) plugins.unshift({ name: persona, config: { prefix: prompt } });
	else plugins[index] = { ...plugins[index], config: { ...plugins[index].config, prefix: prompt } };
	return { ...base, name: name.trim(), plugins };
}

const marker = "learnharness-managed: true";
async function directory(path: string, create = false) {
	if (!isAbsolute(path)) throw invalid();
	if (create) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
	if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw invalid();
	return path;
}

async function documentAt(path: string) {
	const info = await lstat(path);
	if (!info.isFile() || info.nlink !== 1 || info.size > 65536 || await realpath(path) !== path) throw invalid();
	const text = await readFile(path, "utf8");
	if (!text.startsWith("---\n" + marker + "\n")) throw invalid();
	return text;
}

async function skillAction(ctx: Context, edit: Extract<DshAdminEdit, { action: "skill-view" | "skill-save" | "skill-archive" }>): Promise<Partial<DshPanel>> {
	const name = edit.name;
	if (typeof name !== "string" || !isSkillName(name)) throw invalid();
	if (edit.action === "skill-view") {
		await using preset = await ctx.agentPresets.acquireScope("standard");
		const item = await ctx.skills.get(name, { scope: preset.key });
		if (!item) throw invalid();
		let version = "";
		if (item.source === "user-dsh" && localName(name)) {
			const file = join(process.env.DSH_HOME!, "skills", name, "SKILL.md");
			const text = await documentAt(file).catch(() => undefined);
			if (text) version = digest(text);
		}
		return { skill: { name, content: item.content.slice(0, 65536), version } };
	}
	if (!localName(name) || !process.env.DSH_HOME) throw invalid();
	const home = await directory(process.env.DSH_HOME);
	const root = await directory(join(home, "skills"), true);
	const dir = join(root, name);
	const file = join(dir, "SKILL.md");
	if (edit.action === "skill-archive") {
		await directory(dir);
		const archive = await directory(join(home, "skill-archive"), true);
		await withFileLock(join(root, name), async () => {
			if (digest(await documentAt(file)) !== edit.version) throw invalid();
			await rename(dir, join(archive, name + "-" + randomUUID()));
		});
	} else {
		if (typeof edit.description !== "string" || !edit.description.trim() || edit.description.length > 640 ||
			typeof edit.content !== "string" || !edit.content.trim() || edit.content.length > 8000) throw invalid();
		const text = ["---", marker, "name: " + name, "description: " + JSON.stringify(edit.description), "---", "", edit.content.trim(), ""].join("\n");
		if (edit.version === undefined) {
			await mkdir(dir, { mode: 0o700 });
			await directory(dir);
			await writeFile(file, text, { flag: "wx", mode: 0o600 });
		} else {
			await directory(dir);
			await withFileLock(join(root, name), async () => {
				if (digest(await documentAt(file)) !== edit.version) throw invalid();
				await writeFileAtomic(file, text, { mode: 0o600 });
			});
		}
	}
	return {};
}

const routingNamespace = "subagent-model-selection-settings";

export async function libraryAction(ctx: Context, edit: DshAdminEdit) {
	if (edit.action === "primary-model") {
		const { provider, model, effort } = edit.choice;
		const current = ctx.agentDefaultModel.currentSelection();
		if (edit.initialize) {
			const entry = ctx.configEditor.configuration().find(r => r.entry.options.id === "agent-default-model");
			if (!entry || entry.override?.provider || entry.override?.model) return {};
		}
		if (current.provider !== provider || current.model !== model || current.reasoningEffort !== effort) {
			ctx.llm.providerRetryPolicy(provider);
			await ctx.agentDefaultModel.saveSelection({ provider, model, ...(effort && { reasoningEffort: ReasoningEffortId(effort) }) });
		}
		return {};
	}
	if (edit.action === "assistant-limits") {
		const { maxDepth, maxActiveSubagents } = edit.limits;
		if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || !Number.isSafeInteger(maxActiveSubagents) || maxActiveSubagents < 1) throw invalid();
		await ctx.settingsController.mutate("subagent", [
			{ op: "set", path: ["maxDepth"], value: maxDepth },
			{ op: "set", path: ["maxActiveSubagents"], value: maxActiveSubagents },
		], edit.revision);
		return {};
	}
	if (edit.action === "assistant-routes") {
		const { defaultModel, allowedModels } = edit;
		if (allowedModels && (!allowedModels.length || new Set(allowedModels.map(m => JSON.stringify([m.provider, m.model]))).size !== allowedModels.length)) throw invalid();
		await ctx.settingsController.mutate(routingNamespace, [
			defaultModel ? { op: "set", path: ["defaultModel"], value: defaultModel } : { op: "unset", path: ["defaultModel"] },
			{ op: "set", path: ["enabled"], value: !!allowedModels },
			...(allowedModels ? [{ op: "set" as const, path: ["allowedModels"], value: allowedModels }] : []),
		], edit.revision);
		return {};
	}
	if ("id" in edit) return presetAction(ctx, edit);
	if (edit.action === "skill-view" || edit.action === "skill-save" || edit.action === "skill-archive") return skillAction(ctx, edit);
	throw invalid();
}

export async function desktopLibrary(ctx: Context): Promise<Pick<DshPanel, "skills" | "presets" | "subagent">> {
	const inserted = new Set(ctx.configEditor.entries().filter(e => e.options.name === agentPreset).map(e => e.options.id));
	const presets = (await ctx.agentPresets.remoteExportList()).presets.map(p => ({
		id: p.id, name: p.name, description: p.description, isDefault: p.isDefault, editable: inserted.has(prefix + p.id),
	}));
	await using preset = await ctx.agentPresets.acquireScope("standard");
	const skills = (await ctx.skills.list({ scope: preset.key })).map(s => ({
		name: s.name, description: s.description || "", source: s.source, editable: s.source === "user-dsh" && localName(s.name),
	}));
	const routes = ctx.get("subagentModelSelection");
	const namespaces = ctx.settingsController.describe().namespaces;
	return { skills, presets, subagent: routes && {
		defaultModel: routes.defaultRoute(), allowedModels: routes.allowedRoutes(), limits: subagentLimits(ctx),
		limitsRevision: namespaces.find(n => n.ns === "subagent")?.revision,
		routesRevision: namespaces.find(n => n.ns === routingNamespace)?.revision,
	} };
}
