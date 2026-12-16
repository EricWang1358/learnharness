/** Only a future trusted desktop startup owner may call this private flow.
 * Never export it from HTTP, renderer code or an unverified file picker. */
import {
	LegacyFirstRunImportError, readLegacyFirstRunChoiceState, runLegacyFirstRunImport, saveLegacyFirstRunSkip,
} from "./legacy-first-run-import.ts";

type Check = () => boolean | Promise<boolean>;

export interface LegacyFirstRunAuthority {
	/** Fixed fork profile from native launch configuration, not from a UI request. */
	forkProfileDir: string;
	/** The native owner must hold the profile/startup boundary until return.
	 * In particular, these checks do not take or impersonate an OS app lock. */
	verifyFirstRun: Check;
}

export type LegacyFirstRunChoice =
	| { kind: "skip" }
	| {
		kind: "import";
		/** A trusted selector's canonical data root, not the original app's profile root. */
		sourceDataDir: string;
		/** Positive evidence the legacy writer is stopped or a stable read-only snapshot is held.
		 * It must remain valid through return. No note pointer is treated as a file capability. */
		verifySourceClosed: Check;
	};

export interface LegacyFirstRunDecision {
	state: "imported" | "skipped";
	changed: boolean;
}

/** Read only the fork's decision on restart. In particular this never opens
 * the original profile, nor does it turn an invalid choice into "undecided". */
export function inspectLegacyFirstRunChoice(forkProfileDir: string) {
	return { state: readLegacyFirstRunChoiceState(forkProfileDir) };
}

export async function completeLegacyFirstRunChoice(
	authority: LegacyFirstRunAuthority,
	choice: LegacyFirstRunChoice,
): Promise<LegacyFirstRunDecision> {
	const { forkProfileDir: profile, verifyFirstRun } = authority;
	const verify = async () => {
		if (await Promise.resolve().then(verifyFirstRun).catch(() => false) !== true) {
			throw new LegacyFirstRunImportError("first-run-not-owned");
		}
	};
	if (choice.kind === "skip") {
		await verify();
		return { state: "skipped", changed: await saveLegacyFirstRunSkip(profile, verify) };
	}
	if (choice.kind !== "import") throw new LegacyFirstRunImportError("first-run-not-owned");
	// Pin both paths and the exact source capability before any async check.
	const { sourceDataDir, verifySourceClosed } = choice;
	await verify();
	const result = await runLegacyFirstRunImport({ kind: "import", forkProfileDir: profile, sourceDataDir, verifySourceClosed }, verify);
	if (result.status === "skipped") throw new LegacyFirstRunImportError("choice-conflict");
	return { state: "imported", changed: result.status === "imported" };
}
