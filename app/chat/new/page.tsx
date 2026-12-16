import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { NewSession } from "@/components/new-session";
import { privateDshBetaPageTransportAuthorized, privateDshBetaRequested, readSettingsRecord } from "@/src/server";
import { slotsConfigured } from "@/src/core";

export const dynamic = "force-dynamic";

/**
 * The draft view behind "+ New session" (owner, 2026-09-13): NO session is
 * created until the first message is sent — the view is a sessionless empty
 * chat; on send it creates the chat (title = that message) and redirects to
 * the real page, whose initialPrompt path delivers the message as turn 1.
 * Static segment beats the dynamic [id] route — "new" is never a chat id.
 *
 * The draft's model control binds the STRONG SLOT (the new-session
 * default); the session the first send creates is stamped from it
 * server-side (per-session models, owner 2026-09-28).
 */
export default async function NewSessionPage({
	searchParams,
}: {
	searchParams: Promise<{ mode?: string }>;
}) {
	if (privateDshBetaRequested()) {
		if (!privateDshBetaPageTransportAuthorized(await headers())) notFound();
		// The authenticated create handler owns native model admission.
		// A draft is not configured just because it has a managed host.
		return <NewSession initialConfigured={false} managedDshBeta
			ownedProductDshProfile={process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE === "product-v1"} />;
	}
	const { mode } = await searchParams;
	return (
		<NewSession
			initialConfigured={slotsConfigured(readSettingsRecord()?.models)}
			mode={mode === "practice" ? "practice" : "teach"}
		/>
	);
}
