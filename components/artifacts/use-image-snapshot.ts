"use client";

import { useContext, useEffect, useState } from "react";
import { ChatActionsContext } from "@/components/chat";
import type { ImageSnapshot } from "@/src/core";

export function useImageSnapshot(snapshotId?: string, explicitRetry = false, chatIdOverride?: string) {
	const contextChatId = useContext(ChatActionsContext)?.chatId;
	const chatId = chatIdOverride ?? contextChatId;
	const key = chatId && snapshotId ? `${chatId}/${snapshotId}` : undefined;
	const [requested, request] = useState({ key, attempt: 0 });
	// Returning to an old image is a fresh visit, not a replay of its retry.
	if (explicitRetry && requested.key !== key) request({ key, attempt: 0 });
	const owner = explicitRetry && key && requested.key === key ? requested : undefined;
	const [loaded, setLoaded] = useState<{ key: string; owner?: typeof requested; image?: ImageSnapshot; failed: boolean }>();
	useEffect(() => {
		if (!key) return;
		const controller = new AbortController();
		void fetch(`/api/chats/${encodeURIComponent(chatId!)}/images/${encodeURIComponent(snapshotId!)}`, { signal: controller.signal, cache: "no-store" })
			.then(async (response) => {
				if (!response.ok) throw new Error("Image snapshot unavailable");
				const image = await response.json() as ImageSnapshot;
				if ((image.mimeType !== "image/png" && image.mimeType !== "image/jpeg") || typeof image.data !== "string" || !Number.isInteger(image.width) || image.width <= 0 || !Number.isInteger(image.height) || image.height <= 0) throw new Error("Invalid image snapshot");
				if (!controller.signal.aborted) setLoaded({ key, owner, image, failed: false });
			})
			.catch(() => { if (!controller.signal.aborted) setLoaded({ key, owner, failed: true }); });
		return () => controller.abort();
	}, [key, chatId, snapshotId, owner]);
	const current = loaded && loaded.key === key && loaded.owner === owner ? loaded : undefined;
	const retry = owner && key ? () => {
		if (!current?.failed) return;
		request(previous => previous === owner ? { key, attempt: owner.attempt + 1 } : previous);
	} : undefined;
	// The stored bytes for this exact key are immutable. It is safe to
	// keep them visible during a revisit, but never reuse an old failure.
	const image = current?.image ?? (!current && loaded && loaded.key === key ? loaded.image : undefined);
	return { image, failed: current?.failed ?? Boolean(snapshotId && !chatId),
		retry, retrying: !!owner?.attempt && !current };
}
