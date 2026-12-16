import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { AgentDefaultModelConfig } from "@deepseek-ai/dsh-agent-default-model";
import { INSTALL_ANCHOR } from "@deepseek-ai/dsh/profile-boot";
import { PROFILE_PATCH_FILENAME } from "@deepseek-ai/dsh-app-boot";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-config-editor";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { PrivateBetaDshDefault } from "../../src/core/contracts/dsh-classroom.ts";

const pluginName = "@deepseek-ai/dsh-agent-default-model";
const rowId = "agent-default-model";
const label = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const modelId = /^[A-Za-z0-9][A-Za-z0-9_.+@-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.+@-]*)*(?::[A-Za-z0-9][A-Za-z0-9_.+-]*)?$/u;

function dir(path: string): boolean {
	return !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && !relative(path, realpathSync.native(path));
}

function configFile(path: string, optional = false): boolean {
	const file = lstatSync(path, { throwIfNoEntry: false });
	return file === undefined ? optional
		: file.isFile() && file.nlink === 1 && file.size <= 256 * 1024 && !relative(path, realpathSync.native(path));
}

function selection(value: unknown): PrivateBetaDshDefault | undefined {
	if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return;
	const { provider, model, reasoningEffort } = value as Record<string, unknown>;
	if (Object.keys(value).some(key => key !== "provider" && key !== "model" && key !== "reasoningEffort") ||
		typeof provider !== "string" || !label.test(provider) || typeof model !== "string" || model.length > 256 ||
		!modelId.test(model) || (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || !label.test(reasoningEffort)))) return;
	return { provider, model, ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }) };
}

function matches(value: unknown, chosen: PrivateBetaDshDefault): boolean {
	const other = selection(value);
	return !!other && other.provider === chosen.provider && other.model === chosen.model && other.effort === chosen.effort;
}

/** Verify the exact active native editor and its profile before a read or edit. */
export function privateModelEditor(ctx: Context) {
	const unavailable = () => new Error("DSH profile selection unavailable");
	try {
		const profile = ctx.get("profileContext");
		const home = process.env.DSH_HOME;
		if (!profile || !home || !isAbsolute(home) || profile.name !== "web" ||
			relative(profile.home, home) || relative(profile.installAnchor, INSTALL_ANCHOR)) throw unavailable();
		const profiles = join(home, "profiles");
		const profileDir = join(profiles, "web");
		const patch = join(profileDir, PROFILE_PATCH_FILENAME);
		if (relative(profile.dir, profileDir) || relative(profile.patchPath, patch) ||
			!dir(home) || !dir(profiles) || !dir(profileDir) || !configFile(join(profileDir, "package.json")) ||
			!configFile(patch, true) || !configFile(join(home, PROFILE_PATCH_FILENAME), true)) throw unavailable();

		// Use the locked editor's installed-layer provenance, not an inference
		// from whatever default the live service returned. The stock bundle also
		// supplies a live default with no user override at all.
		const editor = ctx.get("configEditor");
		const service = ctx.get("agentDefaultModel");
		if (!editor || relative(editor.documentPath, patch) || !(service instanceof AgentDefaultModelConfig)) throw unavailable();
		const rows = editor.configuration().filter(row => row.entry.options.id === rowId);
		const row = rows.length === 1 ? rows[0] : undefined;
		const namespace = row?.entry.moduleNamespace as { default?: unknown } | undefined;
		const fiber = row?.entry.fiber;
		const owned = fiber && [...fiber.provisions].find(provision => provision.name === "agentDefaultModel");
		// Cordis creates caller-scoped service proxies. Compare the active
		// provision from the locked reflection API, not those proxy objects.
		if (!row || row.inserted || row.entry.options.name !== pluginName || namespace?.default !== AgentDefaultModelConfig ||
			!owned || ctx.reflect._getImpl("agentDefaultModel") !== owned) throw unavailable();
		return { editor, service, row };
	} catch { throw unavailable(); }
}

/** Null means an owned, working reader could not prove an explicit selection.
 * Invalid scope or a failed read is an availability error, not a setup hint. */
export function readExplicitDefaultModel(ctx: Context): PrivateBetaDshDefault | null {
	try {
		const { service, row } = privateModelEditor(ctx);
		const chosen = selection(service.currentSelection());
		if (!chosen || !matches(row.entry.options.config, chosen) || !matches(row.override, chosen)) return null;
		// Exact registered route metadata. This is not a credential check,
		// a model discovery call, or an invocation of the adapter.
		ctx.llm.providerRetryPolicy(chosen.provider);
		return chosen;
	} catch (error) {
		if (error instanceof LlmError && error.code === "NO_ADAPTER") return null;
		// Do not forward SDK diagnostics, local paths, or raw profile data.
		throw new Error("DSH profile selection unavailable");
	}
}
