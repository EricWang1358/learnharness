"use client";

import { useUiText, useUiLanguage } from "../ui-language";
import { Hint } from "@/components/ui/hint";

import { Settings } from "lucide-react";
import { usePlugins } from "@/components/plugins";
import type { FrontendPlugin } from "@/components/plugin-manager";
import { Toggle } from "./controls";

/** The installed row and the catalog detail view use the same lifecycle controls. */
export function PluginEnableControls({ plugin, onSettings, settingsWhenDisabled = false }: { plugin: FrontendPlugin; onSettings: () => void; settingsWhenDisabled?: boolean }) {
	const { manager, snapshot } = usePlugins();
	const { info } = plugin;
	const uiText = useUiText();
	const name = info.origin === "core" && info.manifest ? uiText(info.manifest.name) : info.manifest?.name ?? info.id;
	const zh = useUiLanguage() === "zh";
	const settingsLabel = zh ? name + "设置" : `Settings for ${name}`;
	return <>
		{(info.enabled || settingsWhenDisabled) && <Hint label={settingsLabel}><button type="button" aria-label={settingsLabel}
			className="flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			onClick={onSettings}><Settings className="size-3.5" aria-hidden="true" /></button></Hint>}
		<Toggle label={zh ? "启用" + name : `Enable ${name}`} checked={info.enabled}
			pending={plugin.busy || snapshot.refreshing || (info.origin === "community" && snapshot.communityChanging)}
			disabled={!manager || (info.restartRequired && !info.enabled) || (!info.manifest && !info.enabled)}
			onChange={enabled => void manager?.setEnabled(info.id, enabled)} />
	</>;
}
