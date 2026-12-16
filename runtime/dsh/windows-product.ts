import type { Context } from "@deepseek-ai/cordis";
import type { LlmResolvedModelInfo } from "@deepseek-ai/dsh-llm";
import { resolveAdapterOptions } from "@deepseek-ai/dsh-llm-deepseek";
import type { PrivateBetaDshDefault as Choice } from "../../src/core/contracts/dsh-classroom.ts";
import { privateModelEditor, readExplicitDefaultModel } from "./default-model.ts";
import { openWindowsLessonOwner } from "./windows-lesson-owner.ts";
import { prepareOwnedJsonlWriterProvider } from "./owned-jsonl-writer-provider.ts";
import { createPrivateNativeLessonFiles } from "./private-native-lesson-files.ts";

const unavailable = () => new Error("Windows DSH classroom unavailable");
function matches(a: Choice | null, b: Choice) {
	return a?.provider === b.provider && a.model === b.model && a.effort === b.effort;
}

/** Static local route declarations only. listModels() can discover endpoints
 * or resolve credentials. Never ask for either while choosing a model. */
async function advertised(ctx: Context, live: () => boolean) {
	if (!live()) throw unavailable();
	const choices: Choice[] = [];
	const registered = new Set(ctx.llm.listProviders().map(item => item.id));
	const push = (provider: string, model: string, efforts: readonly string[]) => {
		if (!registered.has(provider) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(provider) ||
			!model || model.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9_.+@/:-]*$/u.test(model)) return;
		for (const effort of efforts.length ? efforts : [undefined]) {
			if (choices.length >= 256) return;
			choices.push({ provider, model, ...(effort === undefined ? {} : { effort }) });
		}
	};
	for (const { entry } of privateModelEditor(ctx).editor.configuration()) {
		if (!entry.fiber || choices.length >= 256) continue;
		const { id, name, config } = entry.options;
		if (id === "llm-deepseek" && name === "@deepseek-ai/dsh-llm-deepseek-api-key") {
			const { models, thinking } = (config ?? {}) as Parameters<typeof resolveAdapterOptions>[0];
			const defaults = resolveAdapterOptions({ models, thinking });
			for (const model of defaults.models) {
				// An explicit effort keeps the inherited stock model distinct
				// from an intentional choice when DSH minimizes the override.
				push("deepseek-official", model.id, thinking === "disabled" ? ["off"] : ["high", "low", "off", "max"]);
			}
		} else if (name === "@deepseek-ai/dsh-llm-pi-ai/provider" && config) {
			const { provider, models } = config as { provider?: string; models?: { id?: string }[] };
			if (!provider || !registered.has(provider) || !Array.isArray(models)) continue;
			for (const item of models.slice(0, 64)) {
				if (!live()) throw unavailable();
				if (typeof item?.id !== "string") continue;
				const info: LlmResolvedModelInfo | undefined = await ctx.llm.resolveModelInfo(provider, item.id).catch(() => undefined);
				if (info?.provider === provider && info.id === item.id) {
					push(provider, item.id, info.reasoning?.efforts.map(e => e.id) ?? []);
				}
			}
		}
	}
	if (!live()) throw unavailable();
	return choices;
}

export async function prepareWindowsProduct() {
	const owner = openWindowsLessonOwner();
	try {
		const provider = await prepareOwnedJsonlWriterProvider(owner.profile);
		const native = createPrivateNativeLessonFiles(owner.profile);
		const binding = Object.freeze({ provider, native, installedWriter: true as const });
		let editing = false;
		return Object.freeze({
			binding,
			async defaultModel(ctx: Context) {
				if (editing || !owner.settingsCurrent()) throw unavailable();
				const selected = readExplicitDefaultModel(ctx);
				if (!owner.settingsCurrent()) throw unavailable();
				if (!selected) return null;
				// A saved provider can outlive a model or one of its effort
				// levels. Only a tuple still offered to the picker can start a
				// lesson, even when it parses as a valid DSH override.
				const choices = await advertised(ctx, () => !editing && owner.settingsCurrent());
				if (editing || !owner.settingsCurrent() || !matches(readExplicitDefaultModel(ctx), selected)) throw unavailable();
				return choices.some(choice => matches(choice, selected)) ? selected : null;
			},
			async choices(ctx: Context) {
				if (editing) throw unavailable();
				return advertised(ctx, owner.settingsCurrent);
			},
			async select(ctx: Context, choice: Choice, signal: AbortSignal) {
				if (editing || !choice || Object.keys(choice).some(k => !["provider", "model", "effort"].includes(k))) throw unavailable();
				editing = true;
				try {
					const live = () => !signal.aborted && owner.settingsCurrent();
					const offered = (await advertised(ctx, live)).find(c => matches(c, choice));
					if (!offered || !live()) throw unavailable();
					const { editor, row } = privateModelEditor(ctx);
					// This is DSH's own default-model edit. Recheck inside the
					// editor's exclusive transaction, after its asynchronous lock.
					await editor.edit(row.entry, () => {
						if (!live() || privateModelEditor(ctx).row.entry !== row.entry) throw unavailable();
						return { provider: offered.provider, model: offered.model,
							...(offered.effort === undefined ? {} : { reasoningEffort: offered.effort }) };
					});
					if (!live()) throw unavailable();
					const saved = readExplicitDefaultModel(ctx);
					if (!saved || !matches(saved, offered) || !live()) throw unavailable();
					return saved;
				} finally { editing = false; }
			},
			close: owner.close,
		});
	} catch {
		owner.close();
		throw unavailable();
	}
}
