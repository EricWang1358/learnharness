/** Optional flavor switches — default ON when omitted. Independent of
 *  the enumerated TEACHING_CHOICES preferences so defaults keep the two
 *  behavior switches active without writing to disk. */
export interface TeachingFlavor {
	crossContextMastery?: boolean;
	guessCalibrate?: boolean;
}

export function parseTeachingFlavor(value: unknown, source: "api" | "disk" = "api"): TeachingFlavor | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const result: TeachingFlavor = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key !== "crossContextMastery" && key !== "guessCalibrate") {
			if (source === "api") return;
			continue;
		}
		if (typeof entry !== "boolean") {
			if (source === "api") return;
			continue;
		}
		Object.assign(result, { [key]: entry });
	}
	return result;
}

/** A missing field leaves the existing pedagogy intact. No learner text or
 *  credentials are part of these preferences. */
export const TEACHING_CHOICES = {
	assessment: ["quick", "challenge", "skip"],
	path: ["core", "transfer"],
	pace: ["brisk", "guided", "example"],
	difficulty: ["foundation", "stretch", "exam"],
	emphasis: ["mixed", "apply", "diagnose"],
	feedback: ["brief", "reasoning", "hints"],
	materials: ["original", "variations"],
	finale: ["recap", "offer", "case"],
} as const;

export type TeachingPreference = keyof typeof TEACHING_CHOICES;
export type TeachingPreferences = {
	[K in TeachingPreference]?: (typeof TEACHING_CHOICES)[K][number];
};

/** Reject invalid writes. On disk, keep other recognized fields when
 *  reading a newer record with choices this build doesn't support. */
export function parseTeachingPreferences(value: unknown, source: "api" | "disk" = "api"): TeachingPreferences | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const result: TeachingPreferences = {};
	for (const [key, choice] of Object.entries(value)) {
		if (!Object.hasOwn(TEACHING_CHOICES, key) ||
			!(TEACHING_CHOICES[key as TeachingPreference] as readonly unknown[]).includes(choice)) {
			if (source === "api") return;
			continue;
		}
		Object.assign(result, { [key]: choice });
	}
	return result;
}
