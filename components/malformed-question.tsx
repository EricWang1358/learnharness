"use client";

import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { useUiText } from "@/components/ui-language";

/** Recovery belongs to the transcript, never the answer dock. The caller
 * only offers it for the current saved malformed batch, not failed/aborted
 * generations or historical attempts. */
export function MalformedQuestion({ onRetry, disabled, reason }: {
	onRetry?: () => void;
	disabled?: boolean;
	reason?: string;
}) {
	const uiText = useUiText();
	return (
		<div data-testid="malformed-question" className="my-2 rounded-xl border border-dashed bg-card/60 p-3 text-sm text-muted-foreground">
			<p>This question could not be displayed.{onRetry ? " Retry it or send a message to continue." : ""}</p>
			{onRetry && <Hint label={uiText("Retry question")} description={reason ?? uiText("Requests a replacement from the model.")} side="top">
				<Button type="button" variant="outline" size="xs" className="mt-2" disabled={disabled}
					data-testid="retry-malformed-question" onClick={onRetry}>
					Retry question
				</Button>
			</Hint>}
			{reason && <p className="mt-1 text-xs">{reason}</p>}
		</div>
	);
}
