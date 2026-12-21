"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { OrganizationAction, SourceDirectory } from "@/src/core";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { useUiText } from "./ui-language";

/**
 * The shared source organization (folders + placements), read and changed
 * through the existing /api/graph/sources route. The session sidebar and the
 * graph's folder filter use this; Chains keeps its own established reader
 * over the same route. Operation-based writes only — never whole-state.
 *
 * A failed read leaves `directory` undefined: callers fall back to their
 * folder-less presentation instead of failing.
 */
export function useSourceDirectory(enabled: boolean) {
	const uiText = useUiText();
	const [directory, setDirectory] = useState<SourceDirectory>();
	const [failure, setFailure] = useState("");
	const [createRefreshFailed, setCreateRefreshFailed] = useState<symbol>();
	const createNeedsRefresh = useRef<symbol | undefined>(undefined);
	const version = useRef(0);
	const request = useRef<AbortController | null>(null);
	const tail = useRef<Promise<unknown>>(Promise.resolve());

	const read = useCallback(async () => {
		const current = ++version.current;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		try {
			const response = await fetch("/api/graph/sources", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("Could not read folders.");
			const body = await response.json() as SourceDirectory;
			if (!controller.signal.aborted && current === version.current) {
				setDirectory(body);
				if (createNeedsRefresh.current) {
					createNeedsRefresh.current = undefined;
					setCreateRefreshFailed(undefined);
				}
			}
		} catch {
			// Keep the last good organization. Only a confirmed create needs
			// a notice, and a superseded read cannot set or clear that notice.
			if (createNeedsRefresh.current && !controller.signal.aborted && current === version.current) setCreateRefreshFailed(createNeedsRefresh.current);
		}
	}, []);

	useEffect(() => {
		if (!enabled) return;
		void read();
		return () => { version.current++; request.current?.abort(); request.current = null; };
	}, [enabled, read]);
	useServerEvent("sources-changed", () => { if (enabled) void read(); });
	useServerEvent("chats-changed", () => { if (enabled) void read(); });
	useServerResync(() => { if (enabled) void read(); });

	const change = useCallback((action: OrganizationAction): Promise<string | undefined> => {
		const operation = tail.current.catch(() => {}).then(async () => {
			try {
				const response = await fetch("/api/graph/sources", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(action),
				});
				const body = await response.json() as { createdFolderId?: unknown; error?: unknown };
				if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "Could not save folders.");
				// The acknowledgement describes the directory at commit time; a
				// later window's write may already be reflected in an SSE read.
				// Never install the POST snapshot. Reconcile with a fresh GET.
				const createdFolderId = typeof body.createdFolderId === "string" ? body.createdFolderId : undefined;
				if (action.action === "create-folder" && createdFolderId) createNeedsRefresh.current = Symbol();
				await read();
				setFailure("");
				return createdFolderId;
			} catch (error) {
				setFailure(error instanceof Error ? error.message : String(error));
				throw error;
			}
		});
		tail.current = operation;
		return operation;
	}, [read]);

	const clearFailure = () => {
		if (failure) setFailure("");
		else if (createRefreshFailed) {
			// Dismiss this notice, not a subsequent creation still refreshing.
			if (createNeedsRefresh.current === createRefreshFailed) createNeedsRefresh.current = undefined;
			setCreateRefreshFailed(previous => previous === createRefreshFailed ? undefined : previous);
		}
	};
	return { directory, failure: failure || (createRefreshFailed ? uiText("Folder created, but the folder list couldn't refresh.") : ""),
		clearFailure, reportFailure: setFailure, change };
}
