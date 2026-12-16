"use client";

import dynamic from "next/dynamic";
import "@/components/dsh-preview/.dsh-markdown-assets/styles.mjs";
import { decodeOfficialMarkdownPreview } from "./official-markdown-input";

const RcDisplayLeaf = dynamic(
	() => import("@/components/dsh-preview/.dsh-markdown-assets/preview.mjs").then(module => module.RcDisplayLeaf),
	// The locked renderer's HTML-entity decoder evaluates document at import.
	{ ssr: false },
);

/**
 * Display only. Call from an already-authorized client parent with its current
 * owned bytes. Nothing here grants access, resolves a path, or fetches a file.
 * The owner is responsible for unmounting this child when permission changes.
 */
export function OfficialMarkdownPreview({ bytes }: Readonly<{ bytes: Uint8Array }>) {
	const text = decodeOfficialMarkdownPreview(bytes);
	if (text === null) return null;
	return <section data-dsh-official-markdown="display-only"><RcDisplayLeaf text={text} /></section>;
}
