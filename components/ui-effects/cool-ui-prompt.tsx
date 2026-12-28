"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Sparkles, X } from "lucide-react";
import { ALL_UI_EFFECT_IDS, COOL_UI_PROMPT_VERSION } from "@/src/core";
import { useUiLanguage } from "@/components/ui-language";
import { useUiEffects } from "./hooks.ts";
import { BlurReveal, ShinyText } from "./primitives.tsx";

export function CoolUiPrompt({ disabled = false }: { disabled?: boolean }) {
	const language = useUiLanguage() ?? "zh";
	const isZh = language === "zh";
	const { promptVersion, saveUiEffects } = useUiEffects();
	const [mounted, setMounted] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);

	useEffect(() => {
		setMounted(true);
	}, []);

	// The non-modal announcement occupies the same corner as Send and Next.
	// Defer it for the entire lesson, including initial loads and restores.
	// Navigation is not a dismissal and must not change the saved preference.
	const pathname = usePathname();
	const inChat = pathname === "/chat" || pathname?.startsWith("/chat/");
	const visible = mounted && !disabled && !inChat && !dismissed && promptVersion !== COOL_UI_PROMPT_VERSION;
	const errorCopy = isZh ? "未能保存设置，请重试。" : "Could not save setting. Please try again.";

	const keepCoolUi = useCallback(async () => {
		if (busy) return;
		setBusy(true);
		setSaveError(null);
		try {
			const ok = await saveUiEffects((prev) => ({
				...prev,
				promptVersion: COOL_UI_PROMPT_VERSION,
			}));
			if (ok) setDismissed(true);
			else setSaveError(errorCopy);
		} finally {
			setBusy(false);
		}
	}, [busy, errorCopy, saveUiEffects]);

	const disableAll = useCallback(async () => {
		if (busy) return;
		setBusy(true);
		setSaveError(null);
		try {
			const ok = await saveUiEffects((prev) => ({
				...prev,
				enabledIds: [],
				promptVersion: COOL_UI_PROMPT_VERSION,
			}));
			if (ok) setDismissed(true);
			else setSaveError(errorCopy);
		} finally {
			setBusy(false);
		}
	}, [busy, errorCopy, saveUiEffects]);

	const openSettings = useCallback(async () => {
		if (busy) return;
		setBusy(true);
		setSaveError(null);
		try {
			const ok = await saveUiEffects((prev) => ({
				...prev,
				promptVersion: COOL_UI_PROMPT_VERSION,
			}));
			if (!ok) {
				setSaveError(errorCopy);
				return;
			}
			setDismissed(true);
			if (typeof window !== "undefined") {
				window.dispatchEvent(new CustomEvent("lh:open-settings", { detail: "ui-effects" }));
			}
		} finally {
			setBusy(false);
		}
	}, [busy, errorCopy, saveUiEffects]);

	useEffect(() => {
		if (!visible) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"], dialog[open]')) return;
			void keepCoolUi();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [visible, keepCoolUi]);

	if (!visible) return null;

	const title = isZh ? "✨ 体验 Cool UI 特效版" : "✨ Try Cool UI Effects";
	const count = ALL_UI_EFFECT_IDS.length;
	const body = isZh
		? `已为你默认开启精选的 ${count} 项微交互与氛围动效（支持强度调节与 3 套自定义配置）。随时可在「设置 → UI 特效」中单独选择或一键全部关闭。`
		: `${count} curated micro-interactions and ambient effects are enabled by default (with intensity control and 3 custom preset slots). Customize or turn them all off anytime in Settings → UI Effects.`;
	const keepLabel = isZh ? "继续体验 Cool UI" : "Keep Cool UI";
	const offLabel = isZh ? "全部关闭（恢复素颜）" : "Turn all off";
	const settingsLabel = isZh ? "去设置自定义" : "Customize in Settings";
	const closeLabel = isZh ? "关闭提示" : "Dismiss prompt";

	return (
		<aside
			role="region"
			aria-label={title}
			data-testid="cool-ui-prompt"
			className="lh-fx-glass lh-fx-glow-edge fixed right-4 bottom-4 z-40 w-[min(25rem,calc(100vw-2rem))] rounded-xl border border-border bg-card/95 p-4 text-card-foreground shadow-xl"
		>
			<BlurReveal>
				<div className="flex items-start justify-between gap-2">
					<div className="flex min-w-0 flex-wrap items-center gap-2">
						<Sparkles aria-hidden="true" className="size-4 shrink-0 text-(--lh-accent)" />
						<h3 className="font-ui text-sm font-semibold leading-snug">
							<ShinyText>{title}</ShinyText>
						</h3>
						<span className="rounded-full border border-border bg-muted px-2 py-0.5 font-ui text-[11px] text-foreground/85">
							1.0.10
						</span>
					</div>
					<button
						type="button"
						aria-label={closeLabel}
						data-testid="cool-ui-prompt-dismiss"
						onClick={() => void keepCoolUi()}
						className="shrink-0 cursor-pointer rounded-md p-1 text-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
					>
						<X aria-hidden="true" className="size-3.5" />
					</button>
				</div>
				<p className="mt-2 font-prose text-sm leading-relaxed text-foreground/85">{body}</p>
				{saveError && (
					<p role="alert" data-testid="cool-ui-prompt-error" className="mt-2 font-ui text-xs text-error">
						{saveError}
					</p>
				)}
				<div className="mt-3 flex flex-wrap items-center gap-2">
					<button
						type="button"
						data-testid="cool-ui-prompt-keep"
						disabled={busy}
						onClick={() => void keepCoolUi()}
						className="lh-fx-primary-btn lh-fx-texture-btn cursor-pointer rounded-lg border px-3 py-1.5 font-ui text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
					>
						{keepLabel}
					</button>
					<button
						type="button"
						data-testid="cool-ui-prompt-disable"
						disabled={busy}
						onClick={() => void disableAll()}
						className="cursor-pointer rounded-lg border border-border bg-background px-3 py-1.5 font-ui text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-50"
					>
						{offLabel}
					</button>
					<button
						type="button"
						data-testid="cool-ui-prompt-settings"
						disabled={busy}
						onClick={() => void openSettings()}
						className="cursor-pointer rounded-lg px-2 py-1.5 font-ui text-xs text-foreground/85 underline underline-offset-4 transition-colors hover:text-foreground disabled:opacity-50"
					>
						{settingsLabel}
					</button>
				</div>
			</BlurReveal>
		</aside>
	);
}
