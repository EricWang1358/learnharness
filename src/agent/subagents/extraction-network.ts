import { diagnosticDisplayId } from "../../core/dsh-diagnostic.ts";

const messages = {
	extraction_local_refused: "The local model service refused the connection. Check that it is running and listening on the configured port.",
	extraction_refused: "The connection was refused. Check the model service address and proxy settings.",
	extraction_dns: "The model service address could not be resolved. Check its hostname and DNS settings.",
	extraction_disconnected: "The connection to the model service was interrupted. Check your network or proxy.",
	extraction_timeout: "The model request timed out. Check your connection or try again when the service is less busy.",
	extraction_network: "Could not reach the model service. Check your connection and proxy settings.",
} as const;

type Code = keyof typeof messages;
type Stage = "extractor" | "auditor";

/** Never forward upstream text, URLs or arbitrary addresses. A provider ID
 * comes from the execution that failed, not the settings at display time. */
export class ExtractionNetworkError extends Error {
	readonly provider?: string;
	constructor(
		readonly code: Code, cause: unknown, readonly localPort?: number,
		readonly stage?: Stage, provider?: string,
	) {
		super(messages[code], { cause });
		this.name = "ExtractionNetworkError";
		this.provider = diagnosticDisplayId(provider);
	}
}

const loopback = /^(?:localhost|::1|(?:::ffff:)?127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})$/i;

/** DSH serializes some errors to a single line. Native fetch also wraps
 * socket failures in a generic TypeError whose cause can be an AggregateError. */
export function extractionNetworkError(error: unknown, stage?: Stage, provider?: string): ExtractionNetworkError | undefined {
	const pending = [error];
	let code: Code | undefined;
	for (let i = 0; i < pending.length && i < 12; i++) {
		const item = pending[i];
		if (item instanceof ExtractionNetworkError) return item;
		const err = item && typeof item === "object" ? item as NodeJS.ErrnoException & { address?: string; port?: number } : undefined;
		if (err?.name === "AbortError") continue;
		if (err?.cause) pending.push(err.cause);
		if (item instanceof AggregateError) pending.push(...item.errors.slice(0, 8));
		const text = typeof item === "string" ? item : [err?.code, err?.name, err?.message].join(" ");
		if (/\bECONNREFUSED\b/i.test(text)) {
			const target = /\bECONNREFUSED\s+(?:\[([^\]\s]+)\]|([^\s[\]]+?)):(\d{1,5})(?=$|[\s,;)])/i.exec(text);
			const address = err?.address ?? target?.[1] ?? target?.[2];
			if (address && loopback.test(address)) {
				const port = err?.port ?? Number(target?.[3]);
				return new ExtractionNetworkError("extraction_local_refused", error,
					Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined, stage, provider);
			}
			code = "extraction_refused";
		} else if (!code || code === "extraction_network") {
			if (/\b(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME)\b/i.test(text)) code = "extraction_dns";
			else if (/\b(?:ECONNRESET|EPIPE|UND_ERR_SOCKET)\b|socket hang up/i.test(text)) code = "extraction_disconnected";
			else if (/timeout|timed out|ETIMEDOUT/i.test(text)) code = "extraction_timeout";
			else if (/network|fetch failed|connection error|EHOSTUNREACH|ENETUNREACH/i.test(text)) code = "extraction_network";
		}
	}
	return code && new ExtractionNetworkError(code, error, undefined, stage, provider);
}
