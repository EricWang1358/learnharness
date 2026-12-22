import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { RightPanelHideButton, RightPanelRevealButton } from "../components/right-panel.tsx";
import { PageSurfaceFrame } from "../components/page-surface-frame.tsx";
import { EditableSourceName } from "../components/source-folder-tree.tsx";
import { TreeDisclosure } from "../components/tree-presentation.tsx";
import { SubmittedImages } from "../components/submitted-images.tsx";
import { SessionMermaidContext } from "../components/session-overlay.tsx";

const parse = (el: React.ReactElement) => parseHTML(`<html><body>${renderToStaticMarkup(el)}</body></html>`).document;

const OWNED_ACTION_FILES = [
	"components/chain-table.tsx",
	"components/file-path-drop-zone.tsx",
	"components/graph-view.tsx",
	"components/large-pdf-advice.tsx",
	"components/learner-image-clipboard.tsx",
	"components/page-surface-frame.tsx",
	"components/right-panel.tsx",
	"components/right-panel-tabs.tsx",
	"components/session-destination-dialog.tsx",
	"components/session-find.tsx",
	"components/sidebar.tsx",
	"components/source-folder-tree.tsx",
	"components/startup-message.tsx",
	"components/submitted-images.tsx",
	"components/tree-presentation.tsx",
	"components/update-banner.tsx",
];

describe("navigation/graph/session action hints", () => {
	it("RightPanelHideButton and RightPanelRevealButton use Hint instead of native title", () => {
		const hideDoc = parse(<RightPanelHideButton onHide={() => {}} />);
		const hide = hideDoc.querySelector("button")!;
		assert.equal(hide.getAttribute("aria-label"), "Hide right panel");
		assert.equal(hide.hasAttribute("title"), false);
		assert.equal(hide.getAttribute("data-slot"), "tooltip-trigger");

		const revealDoc = parse(<RightPanelRevealButton target={undefined} />);
		const reveal = revealDoc.querySelector("[data-right-panel-reveal]")!;
		assert.equal(reveal.getAttribute("aria-label"), "Show right panel");
		assert.equal(reveal.hasAttribute("title"), false);
		assert.equal(reveal.getAttribute("data-slot"), "tooltip-trigger");
		assert.equal(reveal.hasAttribute("hidden"), true);
	});

	it("PageSurfaceFrame cornerClose title migrates to Hint without native title", () => {
		const doc = parse(
			<PageSurfaceFrame cornerClose={{ onClose: () => {}, title: "Close", testId: "surface-close" }}>
				<div>Body</div>
			</PageSurfaceFrame>,
		);
		const btn = doc.querySelector('[data-testid="surface-close"]')!;
		assert.equal(btn.getAttribute("aria-label"), "Close");
		assert.equal(btn.hasAttribute("title"), false);
		assert.equal(btn.getAttribute("data-slot"), "tooltip-trigger");
	});

	it("EditableSourceName button keeps its accessible name and attaches Hint", () => {
		const doc = parse(<EditableSourceName name="Lecture Notes" onSave={async () => {}} />);
		const btn = doc.querySelector("button[data-source-rename]")!;
		assert.equal(btn.textContent, "Lecture Notes");
		assert.equal(btn.hasAttribute("title"), false);
		assert.equal(btn.getAttribute("data-slot"), "tooltip-trigger");
	});

	it("SubmittedImages fullscreen button uses Hint and preserves aria-label", () => {
		const doc = parse(
			<SessionMermaidContext.Provider value={{ openMermaid() {}, openFigure() {}, openImage() {} }}>
				<SubmittedImages images={[{ type: "image", mimeType: "image/png", data: "AAAA" }]} />
			</SessionMermaidContext.Provider>,
		);
		const btn = doc.querySelector("button")!;
		assert.equal(btn.getAttribute("aria-label"), "Open submitted image fullscreen");
		assert.equal(btn.hasAttribute("title"), false);
		assert.equal(btn.getAttribute("data-slot"), "tooltip-trigger");
	});

	it("TreeDisclosure wraps with Hint only when aria-label is present and tracks expanded vs collapsed", () => {
		const collapsed = parse(<TreeDisclosure open={false} aria-label="Expand folder Notes" />).querySelector("button")!;
		assert.equal(collapsed.getAttribute("aria-expanded"), "false");
		assert.equal(collapsed.getAttribute("aria-label"), "Expand folder Notes");
		assert.equal(collapsed.hasAttribute("title"), false);
		assert.equal(collapsed.getAttribute("data-slot"), "tooltip-trigger");

		const expanded = parse(<TreeDisclosure open aria-label="Collapse folder Notes" />).querySelector("button")!;
		assert.equal(expanded.getAttribute("aria-expanded"), "true");
		assert.equal(expanded.getAttribute("aria-label"), "Collapse folder Notes");
		assert.equal(expanded.hasAttribute("title"), false);
		assert.equal(expanded.getAttribute("data-slot"), "tooltip-trigger");

		const unlabeled = parse(<TreeDisclosure open={false} />).querySelector("button")!;
		assert.equal(unlabeled.hasAttribute("data-slot"), false);
	});

	it("scoped owned components retain no native action title= on button, Button, or HostCloseButton", () => {
		const offenders: string[] = [];
		const allowed = new Set([
			"title={file}",
			"title={entry.title}",
		]);
		for (const rel of OWNED_ACTION_FILES) {
			const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
			for (const match of src.matchAll(/<(?:button|Button|HostCloseButton)\b[^>]*?\b(title=(?:\{[^}]+\}|"[^"]*"))/gs)) {
				const expr = match[1]!;
				if (!allowed.has(expr)) offenders.push(`${rel}: ${expr}`);
			}
		}
		assert.deepEqual(offenders, []);
	});
});
