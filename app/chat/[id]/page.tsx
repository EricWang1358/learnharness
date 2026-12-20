import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Chat } from "@/components/chat";
import { sessionModelSnapshot, slotsConfigured } from "@/src/core";
import {
	compactionInFlight, getChat, isTurnRunning, privateDshBetaHasCourseId, privateDshBetaOwnsCourse,
	privateDshBetaPageTransportAuthorized, privateDshBetaRequested, privateDshBetaSaveMode, readSettingsRecord, turnDiagnostic, turnFailure,
} from "@/src/server";

export const dynamic = "force-dynamic";

export default async function ChatPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<{ prompt?: string }>;
}) {
	const beta = privateDshBetaRequested();
	// Both HTML and Flight render this loader. Proxy admits only the route;
	// this request still needs the capability and the exact course owner.
	if (beta && !privateDshBetaPageTransportAuthorized(await headers())) notFound();
	const [{ id }, { prompt }] = await Promise.all([params, searchParams]);
	if (beta && !privateDshBetaHasCourseId(id)) notFound();
	const chat = getChat(id);
	if (!chat || (beta && !privateDshBetaOwnsCourse(chat))) notFound();
	// The persistent setup CTA's seed (BYOK, owner 2026-09-22): slotsConfigured
	// over the settings record, server-read — the same gate home/new read. The
	// server's 503 stays the truth; this only decides whether the pill rides.
	const record = readSettingsRecord();
	return (
		<Chat
			key={chat.id}
			chatId={chat.id}
			managedDshBeta={beta}
			lessonSaveMode={beta ? privateDshBetaSaveMode() : undefined}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			// Wave D: the record IS native agent history — the client view is
				// derived app-side (core/view.ts projectView; GET serves the same
				// native messages).
				initialMessages={chat.messages}
			initialError={turnFailure(chat.id)}
			initialDiagnostic={beta ? undefined : turnDiagnostic(chat.id)}
			initialConfigured={slotsConfigured(record?.models)}
			initialSessionModel={beta ? undefined : sessionModelSnapshot(chat.id, chat.settings, record?.models?.strong)}
			initialPrompt={prompt}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={isTurnRunning(chat.id)}
			initiallyCompacting={compactionInFlight(chat.id)}
		/>
	);
}
