import type { PrivateBetaDshDefault } from "./contracts/dsh-classroom.ts";
import { THINKING_LEVELS } from "./settings.ts";

const providerId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const modelId = /^[A-Za-z0-9][A-Za-z0-9_.+@-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.+@-]*)*(?::[A-Za-z0-9][A-Za-z0-9_.+-]*)?$/u;

/** Only the exact selection; never a provider profile, URL or account status. */
export function productDshModelSelection(value: unknown) {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		!Object.hasOwn(value, "provider") || !Object.hasOwn(value, "model") ||
		Object.keys(value).some(key => key !== "provider" && key !== "model" && key !== "effort")) return;
	const { provider, model, effort } = value as Record<string, unknown>;
	if (typeof provider !== "string" || !providerId.test(provider) ||
		typeof model !== "string" || model.length > 256 || !modelId.test(model)) return;
	const thinkingLevel = THINKING_LEVELS.find(level => level === effort);
	if (Object.hasOwn(value, "effort") && thinkingLevel === undefined) return;
	return { provider, model, ...(thinkingLevel === undefined ? {} : { effort: thinkingLevel }) };
}

export type ProductDshChoice = NonNullable<ReturnType<typeof productDshModelSelection>>;
export type ProductDshModelStatus =
	| { status: "not-configured" }
	| { status: "configured"; selection: ProductDshChoice };

export function sameProductDshChoice(a: ProductDshChoice, b: ProductDshChoice) {
	return a.provider === b.provider && a.model === b.model && a.effort === b.effort;
}

/** One explicit action. Never accept a free-form model, provider configuration
 * or profile path as an editor request. The worker also checks membership. */
export function parseProductDshAction(value: unknown) {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		!Object.hasOwn(value, "action")) return;
	const { action, selection } = value as Record<string, unknown>;
	const count = Object.keys(value).length;
	if (action === "list" && count === 1) return { action } as const;
	if (action !== "select" || count !== 2 || !Object.hasOwn(value, "selection")) return;
	const valid = productDshModelSelection(selection);
	if (valid) return { action, selection: valid } as const;
}

export function parseProductDshChoices(value: unknown): ProductDshChoice[] | undefined {
	if (!Array.isArray(value) || value.length > 256) return;
	const choices: ProductDshChoice[] = [];
	for (const item of value) {
		const selection = productDshModelSelection(item);
		if (!selection) return;
		if (!choices.some(choice => sameProductDshChoice(choice, selection))) choices.push(selection);
	}
	return choices;
}

export function productDshModelStatus(defaultModel: PrivateBetaDshDefault | undefined): ProductDshModelStatus {
	const selection = productDshModelSelection(defaultModel);
	return selection ? { status: "configured", selection } : { status: "not-configured" };
}

export function parseProductDshModelStatus(value: unknown): ProductDshModelStatus | undefined {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		!Object.hasOwn(value, "status")) return;
	const { status, selection } = value as Record<string, unknown>;
	const keys = Object.keys(value).length;
	if (status === "not-configured" && keys === 1) return { status };
	if (status !== "configured" || keys !== 2 || !Object.hasOwn(value, "selection")) return;
	const valid = productDshModelSelection(selection);
	if (valid) return { status, selection: valid };
}
