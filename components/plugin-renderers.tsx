"use client";

import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { QUESTION_TOOLS, type ArtifactPartProps, type LhViewPart, type PluginCodeBlockProps, type PluginToolRenderProps } from "@/src/core";
import { usePlugins } from "@/components/plugins";
import { type CodeBlockRegistration, type PluginSnapshot, type ToolRendererRegistration, type PluginMount } from "@/components/plugin-manager";
import { artifactRenderers, artifactToolDisplay } from "@/components/artifacts";
import { LiveToolCard } from "@/components/artifacts/live-tool-card";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import { DispatchCard } from "@/components/artifacts/dispatch-card";
import { JobsContext, pluginJobCallIds } from "@/components/jobs-context";

/** The Markdown dispatch uses this same exclusive built-in language. */
export const BUILTIN_MERMAID_LANGUAGE = "mermaid";

/** Only actual exclusive presentation claims: not every backend/internal tool.
 * A function avoids eager access across the existing artifact/chat module cycle. */
export function reservedToolRendererNames(): string[] {
	return [...new Set([...Object.keys(artifactRenderers), ...QUESTION_TOOLS, "plan_init"])];
}

const PREVIEW_ROWS = "[data-older-transcript-row], [data-restored-transcript-row]";
const MAX_MOUNTS_PER_FRAME = 1;
const pendingMounts = new Set<() => void>();
let mountFrame: number | undefined;
function flushMounts() {
	mountFrame = undefined;
	for (let i = 0; i < MAX_MOUNTS_PER_FRAME && pendingMounts.size; i++) {
		const next = pendingMounts.values().next().value!;
		pendingMounts.delete(next);
		next();
	}
	if (pendingMounts.size && mountFrame === undefined) mountFrame = requestAnimationFrame(flushMounts);
}

function cancelMount(mount: () => void) {
	pendingMounts.delete(mount);
	if (pendingMounts.size || mountFrame === undefined) return;
	cancelAnimationFrame(mountFrame);
	mountFrame = undefined;
}

function enqueueMount(mount: () => void) {
	if (typeof requestAnimationFrame !== "function") return mount();
	pendingMounts.add(mount);
	mountFrame ??= requestAnimationFrame(flushMounts);
}

// Each scroll viewport pauses only its own waiting blocks. Moving queued
// work out of the global frame queue also stops rAF during long flings.
function createScrollGate(root: Element) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waiting = new Set<() => void>();
	function settle() {
		timer = undefined;
		for (const mount of waiting) enqueueMount(mount);
	}
	function scroll() {
		if (timer !== undefined) clearTimeout(timer);
		else for (const mount of waiting) cancelMount(mount);
		timer = setTimeout(settle, 120);
	}
	root.addEventListener("scroll", scroll, { passive: true });
	return {
		refs: 0,
		queue(mount: () => void) {
			waiting.add(mount);
			if (timer === undefined) enqueueMount(mount);
		},
		waiting,
		release() {
			if (--this.refs) return;
			root.removeEventListener("scroll", scroll);
			if (timer !== undefined) clearTimeout(timer);
			scrollGates.delete(root);
		},
	};
}
const scrollGates = new WeakMap<Element, ReturnType<typeof createScrollGate>>();
function acquireScrollGate(root: Element) {
	const gate = scrollGates.get(root) ?? createScrollGate(root);
	if (!gate.refs++) scrollGates.set(root, gate);
	return gate;
}

// IO callbacks for separate editors may arrive in separate microtasks.
// Collect a frame's geometry before disposing any of their plugin roots.
const exits = new Map<HTMLElement, (height: number) => void>();
let exitFrame: number | undefined;
function flushExits() {
	exitFrame = undefined;
	const measured = Array.from(exits, ([host, evict]) => ({ host, evict, height: host.getBoundingClientRect().height }));
	for (const { host, evict, height } of measured) {
		if (exits.get(host) !== evict) continue;
		exits.delete(host);
		evict(height);
	}
}
function cancelExit(host: HTMLElement) {
	if (!exits.delete(host) || exits.size || exitFrame === undefined) return;
	cancelAnimationFrame(exitFrame);
	exitFrame = undefined;
}

function clearPreview(code: HTMLPreElement) {
	code.hidden = true;
	code.textContent = "";
	code.style.minHeight = "";
}

/** Observe the persistent grid, not the preview (hidden once ready) or
 * the empty plugin host (zero height before mounting). */
export function observeCodePreview(host: HTMLElement, code: HTMLPreElement, source: string, start: () => () => void) {
	let dispose: (() => void) | undefined;
	const root = host.closest('[role="log"]')?.firstElementChild;
	const gate = root && typeof IntersectionObserver !== "undefined" ? acquireScrollGate(root) : null;
	let sizing: ResizeObserver | undefined;
	let paint: number | undefined;
	const stopSizing = () => {
		if (paint !== undefined) cancelAnimationFrame(paint);
		paint = undefined;
		sizing?.disconnect();
		sizing = undefined;
	};
	let interacted = false, alive = true;
	const pin = () => { interacted = true; };
	const events = ["pointerdown", "keydown", "beforeinput", "input", "click", "paste", "cut"];
	for (const event of events) host.addEventListener(event, pin, true);
	const mount = () => {
		gate?.waiting.delete(mount);
		if (!alive || !host.isConnected || dispose) return;
		dispose = start();
		const resize = new ResizeObserver(entries => {
			if (sizing !== resize || !entries.some(entry => entry.contentRect.height > 0)) return;
			resize.disconnect();
			sizing = undefined;
			// Allow the shadow editor to paint after its shell first measures.
			if (typeof requestAnimationFrame !== "function") return clearPreview(code);
			paint = requestAnimationFrame(() => {
				paint = undefined;
				clearPreview(code);
			});
		});
		sizing = resize;
		resize.observe(host);
	};
	const pinned = () => interacted || host.contains(host.ownerDocument.activeElement) || !!host.shadowRoot?.activeElement;
	const evict = (height: number) => {
		if (!alive || !dispose || pinned()) return;
		stopSizing();
		if (height > 0) code.style.minHeight = `${Math.round(height)}px`;
		code.textContent = source;
		code.hidden = false;
		dispose();
		dispose = undefined;
	};
	const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
		if (!alive || !host.isConnected || !entries.length) return;
		if (entries.at(-1)!.isIntersecting) {
			cancelExit(host);
			if (dispose) return;
			return gate ? gate.queue(mount) : enqueueMount(mount);
		}
		gate?.waiting.delete(mount);
		cancelMount(mount);
		if (!dispose || pinned()) return;
		exits.set(host, evict);
		if (typeof requestAnimationFrame !== "function") return flushExits();
		exitFrame ??= requestAnimationFrame(flushExits);
	}, { root, rootMargin: "80% 0px" });
	if (observer) observer.observe(code.parentElement!);
	else mount();
	return () => {
		alive = false;
		cancelExit(host);
		cancelMount(mount);
		gate?.waiting.delete(mount);
		gate?.release();
		observer?.disconnect();
		stopSizing();
		for (const event of events) host.removeEventListener(event, pin, true);
		dispose?.();
	};
}

function RendererMount({ registration, mount, label, fallback, corner, markdown, source, language }: {
	registration: CodeBlockRegistration | ToolRendererRegistration;
	mount: PluginMount;
	label: string;
	fallback: ReactNode;
	corner?: ReactNode;
	markdown?: string;
	source?: string;
	language?: string;
}) {
	const { manager } = usePlugins();
	const container = useRef<HTMLDivElement>(null);
	const preview = useRef<HTMLPreElement>(null);
	const [failure, setFailure] = useState<{ mount: PluginMount; error: string }>();
	const failed = failure?.mount === mount;
	// A mounted plugin can still be an empty shell (e.g. a separate React
	// root in shadow DOM). Keep the saved source visible in the same grid
	// cell until the renderer actually takes up space.
	useLayoutEffect(() => {
		const host = container.current;
		const code = preview.current;
		if (!host || !code || !source || !host.closest(PREVIEW_ROWS) || typeof ResizeObserver === "undefined") return;
		code.hidden = false;
		code.textContent = source;
		return () => clearPreview(code);
	}, [mount, source, failed, manager]);
	useEffect(() => {
		const host = container.current;
		if (!manager || !host) return;
		const start = () => manager.mountRenderer(registration, mount, host, error => setFailure({ mount, error }));
		const code = preview.current;
		if (!code || code.hidden || !source || !host.closest(PREVIEW_ROWS)) return start();
		return observeCodePreview(host, code, source, start);
	}, [manager, registration, mount, failed, source]);
	if (!manager || failed) return <>
		{failed && <p role="alert" className="text-xs text-destructive">{label}: {failure.error}</p>}
		{fallback}
	</>;
	const body = <div ref={container} data-plugin-renderer={label} data-selection-markdown={markdown}
		className={source ? "col-start-1 row-start-1 min-w-0" : "min-w-0"} />;
	const content = source ? <div className="grid min-w-0 items-start">
		<pre ref={preview} hidden data-code-preview="" data-code-preview-lang={language} className="col-start-1 row-start-1 m-0 max-h-[42dvh] min-w-0 overflow-auto rounded-xl border bg-background px-4 py-3 font-mono text-sm leading-[1.6]" />
		{body}
	</div> : body;
	// Use a host-owned column; a floating corner could cover the plugin's
	// diagram or controls, and a failed renderer has its own fallback copy.
	return corner ? <div className="group/md grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">{content}{corner}</div> : content;
}

export function PluginCodeBlock({ language, source, meta, incomplete, fallback, corner, getMarkdown }: Omit<PluginCodeBlockProps, "signal"> & {
	fallback: ReactNode;
	corner?: ReactNode;
	getMarkdown?: () => string;
}) {
	const { snapshot } = usePlugins();
	const registration = snapshot.codeBlocks.find(entry => entry.renderer.language === language);
	const mount = useMemo<PluginMount>(() => (container, signal) => registration?.renderer.mount(container, { language, source, meta, incomplete, signal }),
		[registration, language, source, meta, incomplete]);
	if (!registration) return <>{fallback}</>;
	return <RendererMount registration={registration} mount={mount} label={`Plugin code block (${language})`} fallback={fallback} corner={corner} markdown={getMarkdown?.()} source={source} language={language} />;
}

/** Preserve native text (and an honest image attachment note) when no details
 * payload exists. Never serialize image bytes/base64 into the transcript. */
export function nativeToolResultText(result: PluginToolRenderProps["result"]): string | undefined {
	if (!result) return;
	return result.content.map(block => block.type === "text" ? block.text : `[Image attached to the model: ${block.mimeType}]`).join("\n");
}

export function toolFallbackPart(part: LhViewPart): ArtifactPartProps["part"] {
	return {
		...part, type: part.type, state: part.state ?? "input-available", toolCallId: part.toolCallId ?? "",
		output: part.output ?? part.result?.details ?? nativeToolResultText(part.result),
	};
}

/** Ordinary tools retain the expandable trace; accepted background calls use
 * the native dispatch/status card. Custom renderers replace either default body.
 * Disabled, failed, or uninstalled renderers never make native results vanish. */
export function PluginToolRenderer({ part, fallback: suppliedFallback }: { part: LhViewPart; fallback?: ReactNode }) {
	const { snapshot } = usePlugins();
	const jobs = useContext(JobsContext);
	const toolName = part.type.slice("tool-".length);
	const background = part.background as PluginToolRenderProps["background"];
	const pluginId = background?.pluginId, taskId = background?.taskId, status = background?.status;
	const { registration, dispatched } = pluginToolPresentation(part, snapshot.toolRenderers, jobs);
	const content = part.result?.content, details = part.result?.details, isError = part.result?.isError;
	const mount = useMemo<PluginMount>(() => (container, signal) => {
		if (!registration || !isToolState(part.state)) return;
		return registration.renderer.mount(container, {
			toolName, toolCallId: part.toolCallId ?? "", input: part.input, state: part.state,
			output: part.output, errorText: part.errorText,
			...(content ? { result: { content, details, isError: isError ?? false } } : {}),
			...(pluginId !== undefined && taskId !== undefined && status !== undefined ? { background: { pluginId, taskId, status } } : {}), signal,
		});
	}, [registration, toolName, part.toolCallId, part.input, part.state, part.output, part.errorText, content, details, isError, pluginId, taskId, status]);
	if (part.pluginQuestion) return <p role="status" className="text-xs text-muted-foreground">Question unavailable</p>;
	const fallback = suppliedFallback ?? (dispatched
		? <DispatchCard kind="plugin" toolCallId={part.toolCallId ?? ""} />
		: <ToolCallCard part={toolFallbackPart(part)} />);
	if (!registration || !isToolState(part.state)) return fallback;
	return <RendererMount registration={registration} mount={mount} label={`Plugin tool (${toolName})`} fallback={fallback} />;
}

function pluginToolPresentation(part: LhViewPart, registrations: PluginSnapshot["toolRenderers"], jobs: React.ContextType<typeof JobsContext>) {
	const registration = isToolState(part.state)
		? registrations.find(entry => entry.renderer.toolName === part.type.slice("tool-".length))
		: undefined;
	// Native ACK details identify dispatch even before the jobs feed catches up.
	// A later synthetic result must not turn back into its original dispatch.
	const ack = part.result?.details as { jobId?: unknown; dispatched?: unknown } | null | undefined;
	const dispatched = !part.background && part.state === "output-available" && !part.result?.isError && (
		(ack !== null && typeof ack === "object" && typeof ack.jobId === "string" && ack.dispatched === true) ||
		(part.toolCallId !== undefined && pluginJobCallIds(jobs).has(part.toolCallId))
	);
	return { registration, dispatched };
}

function isToolState(state: unknown): state is PluginToolRenderProps["state"] {
	return state === "input-streaming" || state === "input-available" || state === "output-available" || state === "output-error";
}

function builtinToolPresentation(part: LhViewPart) {
	const toolName = part.type.slice("tool-".length);
	const Builtin = Object.hasOwn(artifactRenderers, toolName) ? artifactRenderers[toolName] : undefined;
	const reserved = Builtin || toolName === "plan_init" || (QUESTION_TOOLS as readonly string[]).includes(toolName);
	if (!reserved) return;
	const display = Builtin ? artifactToolDisplay(Builtin, part) : "plain-tool";
	const Renderer = part.state === "input-streaming" ? LiveToolCard : Builtin ?? null;
	return { Renderer, display };
}

export function transcriptToolDisplay(part: LhViewPart, registrations: PluginSnapshot["toolRenderers"], jobs: React.ContextType<typeof JobsContext>) {
	if (part.pluginQuestion) return "visible";
	const builtin = builtinToolPresentation(part);
	if (builtin) return builtin.display;
	const { registration, dispatched } = pluginToolPresentation(part, registrations, jobs);
	return registration || dispatched ? "visible" : "plain-tool";
}

/** Called by chat's default tool branch AFTER its explicit question/dock
 * handling. Built-in cards and the hidden settled plan call remain exclusive;
 * only the generic fallback slot is extensible by plugins. */
export function ToolPartRenderer({ part }: { part: LhViewPart }) {
	// Attempts/unreadable metadata must never fall through to raw payloads or
	// validator error text, including when the renderer is missing.
	if (part.pluginQuestion) return <p role="status" className="text-xs text-muted-foreground">Question unavailable</p>;
	const builtin = builtinToolPresentation(part);
	if (builtin) return builtin.Renderer ? <builtin.Renderer part={part as ArtifactPartProps["part"]} /> : null;
	return <PluginToolRenderer part={part} />;
}
