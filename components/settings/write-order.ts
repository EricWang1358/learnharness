import { createContext, type RefObject } from "react";
import type { UserSettings } from "@/src/core";

// Authority belongs to the persistent host above Settings open/close and
// session routes: a delayed response must not roll back a newer ACK.
export interface SettingsWriteOrder {
	issued: number;
	acknowledged: number;
	disclosureSave?: Promise<void>;
	record?: UserSettings;
	fileAccessError?: string | null;
	pendingWrites: number;
	/** Single FIFO tail for serialized writes (always active in DSH, and while a zoom write is active in non-DSH). */
	dshSave?: Promise<void>;
	/** Unqueued in-flight Settings writes (non-DSH with no active zoom) so a subsequent zoom waits for them. */
	inFlight: Set<Promise<void>>;
	promptDeletion?: Promise<void>;
	cancelPendingZoom?: () => void;
	listeners: Set<(record: UserSettings, fileAccessError: string | null) => void>;
}

export const newWriteOrder = (): SettingsWriteOrder => ({
	issued: 0,
	acknowledged: 0,
	pendingWrites: 0,
	inFlight: new Set(),
	listeners: new Set(),
});

// Settings runs on supported browsers that predate Promise.withResolvers.
export function settingsCompletion() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

export function isConfirmedSettingsSection(
	reply: { settings?: UserSettings; fileAccessError?: string; primaryWarning?: string } | null,
	section: string,
): reply is { settings: UserSettings; fileAccessError?: string; primaryWarning?: string } {
	const stored = reply?.settings;
	return Boolean(
		stored &&
		typeof stored === "object" &&
		!Array.isArray(stored) &&
		stored.version === 1 &&
		stored[section] &&
		typeof stored[section] === "object" &&
		!Array.isArray(stored[section]),
	);
}

export const SettingsWriteOrderContext = createContext<RefObject<SettingsWriteOrder> | null>(null);
