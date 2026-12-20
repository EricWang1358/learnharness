"use client";

import { useSyncExternalStore } from "react";

// The keyboard chain needs a synchronous answer; settings also subscribe
// so the language control locks from connecting until cleanup completes.
export type DictationActivity = "connecting" | "recording" | "trial" | "stopping";
let activity: DictationActivity | null = null;
const listeners = new Set<() => void>();

export function isDictationActive(): boolean { return activity !== null; }

export function setDictationActive(next: boolean, phase: DictationActivity = "recording"): void {
	const value = next ? phase : null;
	if (activity === value) return;
	activity = value;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export function useDictationActive(): boolean {
	return useSyncExternalStore(subscribe, isDictationActive, () => false);
}

/** The modal can cover the live recorder. Share only its phase, never the
 *  device, destination, transcript, recording or a command to operate it. */
export function useDictationActivity() {
	return useSyncExternalStore(subscribe, () => activity, () => null);
}
