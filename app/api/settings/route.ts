/**
 * GET /api/settings — THE user settings record (settings-storage wave,
 * 2026-09-19): the whole delta record at data/settings.json (config.
 * SETTINGS_FILE, via the SettingsStore port). Non-secret by construction —
 * secrets live in auth.json / .env.local and never enter this record.
 *
 *   GET → 200 {settings} (the sanitized delta record — absent keys mean
 *         "factory default", never guessed server-side) or 200
 *         {settings: null} on first boot.
 *
 * Section writes go through PUT /api/settings/[section]; the chat defaults
 * also remain writable via the legacy /api/settings/defaults alias.
 * Resolution to concrete values is the client's/core's job
 * (core/settings-resolution.ts resolveSettings — browser-safe). The response
 * also carries a non-persisted dictationEngine selection (or null) resolved
 * with live legacy Deepgram key presence.
 */

import { availableDictationEngines, readSettingsSnapshot, fileAccessConfigurationError, keyValue } from "@/src/server";
import { selectedDictationEngine } from "@/src/core";

export const dynamic = "force-dynamic";

export async function GET() {
	const fileAccessError = fileAccessConfigurationError();
	const { settings, dictationRoutingValid } = readSettingsSnapshot();
	// DSH starts locally even when the machine has cloud credentials.
	const dictationEngine = dictationRoutingValid
		? process.env.LH_DSH_DESKTOP_PROVIDERS === "1"
			? settings?.dictation?.engine ?? "sensevoice"
			: selectedDictationEngine(settings?.dictation?.engine, Boolean(keyValue("DEEPGRAM_API_KEY")?.trim()))
		: undefined;
	const voice = process.env.LH_DSH_DESKTOP_PROVIDERS === "1"
		? { availableEngines: availableDictationEngines(settings?.dictation) } : {};
	return Response.json({ settings, dictationEngine, ...voice, ...(fileAccessError ? { fileAccessError } : {}) }, { headers: { "Cache-Control": "no-store" } });
}
