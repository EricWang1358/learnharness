import type { Metadata } from "next";
import { JetBrains_Mono, Source_Sans_3 } from "next/font/google";
import { connection } from "next/server";
import "katex/dist/katex.min.css";
import "./globals.css";
import "./ui-effects.css";
import "./dsh-settings.css";
import "./dsh-workspace.css";
import "../dsh-plugin/src/learning-heatmap.css";
import "../components/dsh/classroom-search.css";
import "../dsh-plugin/src/answer-status.css";
import "./dsh-retest.css";
import { LanguageProvider } from "@/components/ui-language";
import { AppShell, SidebarProvider } from "@/components/sidebar";
import { ActivityProvider } from "@/components/activity-dock";
import { ServerEventsProvider } from "@/components/server-events";
import { AppearanceProvider } from "@/components/settings/appearance";
import UpdateBanner from "@/components/update-banner";
import { PluginsProvider } from "@/components/plugins";
import { resolveUiEffects, uiEffectCssVars, uiEffectRootAttrs } from "@/src/core";
import { privateDshBetaRequested, readThemeBoot } from "@/src/server";

// Chrome = JetBrains Mono, teaching prose = Source Sans 3, titles = CMU
// Serif (the bundled lh-cmu @font-face in globals.css — no CDN).
const ui = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains" });
const prose = Source_Sans_3({ subsets: ["latin"], variable: "--font-sans3" });

export const metadata: Metadata = {
	title: process.env.LH_DSH_MAIN_BUILD ? "LearnHarness DSH Main" : "Learning Harness",
	description: "A teacher agent with a memory — sessions, quizzes, and a knowledge graph of what you know.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
	// The theme is server-rendered — its class AND its color variables —
	// so no first frame ever shows the wrong theme. connection(): the
	// record and the theme files are per-machine disk state — without it a
	// prerendered route (settings) would bake the BUILD machine's record.
	await connection();
	const { uiLanguage, appearance, theme, vars } = readThemeBoot();
	const uiEffectsResolved = resolveUiEffects(appearance?.uiEffects);
	const htmlVars = { ...vars, ...uiEffectCssVars(uiEffectsResolved) };
	const htmlFxAttrs = uiEffectRootAttrs(uiEffectsResolved);
	const product = privateDshBetaRequested() && process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1";
	return (
		<html
			lang={uiLanguage === "zh" ? "zh-CN" : "en"}
			className={`${theme.mode} ${ui.variable} ${prose.variable}`}
			style={htmlVars as React.CSSProperties}
			{...htmlFxAttrs}
			suppressHydrationWarning
		>
			<body className="min-h-dvh antialiased">
			<LanguageProvider initial={uiLanguage}>
			{/* The notification channel rides OUTSIDE everything: sidebar, dock,
				 and pages all subscribe as the polls retire (push S3, 2026-10-02). */}
			{product ? (
				<ServerEventsProvider disabled>
					<AppearanceProvider initialAppearance={appearance} initialTheme={theme} skipCatalog>
						<SidebarProvider product>
							<AppShell product>{children}</AppShell>
						</SidebarProvider>
					</AppearanceProvider>
				</ServerEventsProvider>
			) : <>
			<ServerEventsProvider>
				<PluginsProvider>
					<AppearanceProvider initialAppearance={appearance} initialTheme={theme}>
						<SidebarProvider>
							<ActivityProvider>
								<AppShell>{children}</AppShell>
							</ActivityProvider>
						</SidebarProvider>
					</AppearanceProvider>
				</PluginsProvider>
			</ServerEventsProvider>
			{/* Auto-update banner (Wave C): fixed card, Electron-only pushes. */}
			<UpdateBanner />
			</>}
			</LanguageProvider>
		</body>
		</html>
	);
}
