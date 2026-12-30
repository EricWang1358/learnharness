import { clearOpeningPrompt, OPENING_PROMPT_FAILURE, stashOpeningPrompt } from "./opening-prompt";
import { ClipboardImageDraft, type ClipboardImage } from "./clipboard-images";

interface SessionCreation {
	title: string;
	/** A local opening can differ from its display title, including an image
	 * with no text. Never send this field as part of course metadata. */
	openingText?: string;
	workspace?: import("./dsh/workspace").Birth;
	kind?: "practice";
	retestBatch?: import("@/src/core").RetestBatch;
	graphContext?: { propositions: readonly { id: string; name: string; statement: string }[] };
}

/** Per source-composer instance. Retain a successful creation if storage
 * fails, so an unchanged retry does not create another empty session.
 * Changed text/context/settings is a different start, not a stale title.
 */
export class SessionStarter {
	private created?: { identity: string; id: string };

	async start(request: SessionCreation, fetchLike: typeof fetch, settingsIdentity?: string, files: readonly (File | ClipboardImage)[] = [], signal?: AbortSignal): Promise<string> {
		signal?.throwIfAborted();
		const { openingText, ...body } = request;
		const identity = JSON.stringify([request, settingsIdentity]);
		if (this.created?.identity !== identity) {
			if (this.created) clearOpeningPrompt(this.created.id);
			this.created = undefined;
			const res = await fetchLike("/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json", ...(body.retestBatch && { "x-lh-workspace": "1" }) },
				body: JSON.stringify(body),
				signal,
			});
			if (!res.ok) {
				const reason = body.retestBatch && (await res.json().catch(() => null))?.error;
				throw new Error(typeof reason === "string" && reason.length <= 160 ? reason : OPENING_PROMPT_FAILURE);
			}
			const result = await res.json() as { id?: unknown };
			// The server may finish creation after the caller has left. It no
			// longer owns a handoff, even if the late response was successful.
			signal?.throwIfAborted();
			if (typeof result.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(result.id)) throw new Error(OPENING_PROMPT_FAILURE);
			this.created = { identity, id: result.id };
		}
		// The source keeps its own draft on creation/storage failure. The
		// destination owns this opening snapshot across the client navigation.
		const imageDraft = files.length ? new ClipboardImageDraft() : undefined;
		imageDraft?.add(files);
		if (imageDraft?.notice) throw new Error(OPENING_PROMPT_FAILURE);
		if (!stashOpeningPrompt(this.created.id, openingText ?? body.title, false, imageDraft)) throw new Error(OPENING_PROMPT_FAILURE);
		return `/chat/${this.created.id}`;
	}
}
