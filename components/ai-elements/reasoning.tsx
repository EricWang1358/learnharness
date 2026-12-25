"use client";

import { useUiText } from "../ui-language";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { kindOpen, useDisclosure } from "@/components/disclosure-store";
import { useAppearance } from "@/components/settings/appearance";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { ChevronDownIcon } from "lucide-react";
import { BrailleSpinner } from "@/components/braille-spinner";
import type { ComponentProps, ReactNode } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Streamdown } from "streamdown";

import { kbdEventForAction, prepareMarkdownMath } from "@/src/core";
import { streamdownPlugins, streamdownRehypePlugins, streamdownRemend } from "./message";
import { mdComponents } from "@/components/md-blocks";
import { Shimmer } from "./shimmer";

interface ReasoningContextValue {
  isStreaming: boolean;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
}

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

export const useReasoning = () => {
  const context = useContext(ReasoningContext);
  if (!context) {
    throw new Error("Reasoning components must be used within Reasoning");
  }
  return context;
};

export type ReasoningProps = Omit<ComponentProps<typeof Collapsible>, "defaultOpen"> & {
  isStreaming?: boolean;
  /** Preserve a manually expanded trace while the same DSH turn continues. */
  holdOpen?: boolean;
  /** A provider may send a complete trace with its first prose or tool. */
  arriving?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

const AUTO_CLOSE_DELAY = 1000;

export const Reasoning = memo(
  ({
    className,
    isStreaming = false,
    arriving = false,
    holdOpen = false,
    open,
    onOpenChange,
    children,
    ...props
  }: ReasoningProps) => {
    // Reveal the current DSH stream on first mount only. A later chunk
    // must never undo a manual collapse or a keyboard disclosure choice.
    const [ownOpen, setOwnOpen] = useDisclosure("agentThinking", arriving || (holdOpen && isStreaming));
    const expandByDefault = useAppearance().appearance.expandByDefault.agentThinking;
    const controlled = open !== undefined;
    const isOpen = open ?? ownOpen;
    const setIsOpen = useCallback(
      (next: boolean) => {
        setOwnOpen(next);
        onOpenChange?.(next);
      },
      [setOwnOpen, onOpenChange]
    );
    const hasEverStreamedRef = useRef(isStreaming || arriving);
    const [hasAutoClosed, setHasAutoClosed] = useState(false);
    const openedAfterSettle = useRef(false);

    // Auto-close when streaming ends (once only, and only if it ever
    // streamed) tidies a row the learner opened by itself. When every row
    // of the kind is open, by the setting or a shortcut, closing this one
    // would leave the chat in mixed states, so it stays open.
    useEffect(() => {
      if (isStreaming || holdOpen) {
        openedAfterSettle.current = false;
        return;
      }
      const manuallyReopened = () => !controlled && openedAfterSettle.current;
      if (
        !kindOpen("agentThinking", expandByDefault) &&
        hasEverStreamedRef.current &&
        isOpen &&
        !hasAutoClosed &&
        !manuallyReopened()
      ) {
        const timer = setTimeout(() => {
          if (kindOpen("agentThinking", expandByDefault) || manuallyReopened()) return;
          setIsOpen(false);
          setHasAutoClosed(true);
        }, AUTO_CLOSE_DELAY);

        return () => clearTimeout(timer);
      }
    }, [expandByDefault, isStreaming, holdOpen, isOpen, setIsOpen, hasAutoClosed, controlled]);

    const handleOpenChange = useCallback(
      (newOpen: boolean) => {
        // End-of-stream cleanup must not close a later, explicit reading view.
        if (!controlled && newOpen && !isStreaming && !holdOpen) openedAfterSettle.current = true;
        setIsOpen(newOpen);
      },
      [controlled, isStreaming, holdOpen, setIsOpen]
    );

    const contextValue = useMemo(
      () => ({ isOpen, isStreaming, setIsOpen }),
      [isOpen, isStreaming, setIsOpen]
    );

    return (
      <ReasoningContext.Provider value={contextValue}>
        <Collapsible
          className={cn("not-prose mb-4", className)}
          onOpenChange={handleOpenChange}
          open={isOpen}
          {...props}
        >
          {children}
        </Collapsible>
      </ReasoningContext.Provider>
    );
  }
);

export type ReasoningTriggerProps = ComponentProps<
  typeof CollapsibleTrigger
> & {
  getThinkingMessage?: (isStreaming: boolean) => ReactNode;
};

/* The settled label (owner round, 2026-10-05): static "Agent's thinking" —
   the duration was live-turn state that died on remount anyway ("thought
   for a few seconds"), bookkeeping for information we knowingly lose. The
   label pairs with the user's collapsed "Your thinking" rows — one
   language; motion (spinner + shimmer) stays the working signal. */
const defaultGetThinkingMessage = (isStreaming: boolean, uiText: (s: string) => string) => {
  if (isStreaming) {
    return <Shimmer duration={1}>{uiText(process.env.LH_RELEASE_PREFIX === "dsh-" ? "思考中…" : "Thinking...")}</Shimmer>;
  }
  return <p>{uiText(process.env.LH_RELEASE_PREFIX === "dsh-" ? "思考过程" : "AGENT’S THINKING")}</p>;
};

export const ReasoningTrigger = memo(
  ({
    className,
    children,
    getThinkingMessage,
    ...props
  }: ReasoningTriggerProps) => {
    const { isStreaming, isOpen } = useReasoning();
    const uiText = useUiText();

    return (
      <CollapsibleTrigger
        className={cn(
          /* The heading register (owner round 4, 2026-10-05): the small
             mono caps of the card eyebrows — matching YOUR THINKING, whose
             rail offsets it by exactly the one-character difference. */
          "flex w-full items-center gap-2 text-muted-foreground text-xs font-medium uppercase tracking-wide transition-colors hover:text-foreground",
          className
        )}
        {...props}
        /* FOCUS HYGIENE (owner, keyboard round 2026-10-10): a pointer click
           on the thinking toggle must not leave focus here — the learner's
           next Enter submits, it must not re-toggle. Radix composes this
           with its own toggle handler. */
        onClick={(e) => blurAfterPointerClick(e)}
      >
        {children ?? (
          <>
            {/* The working-state grammar (owner, streaming round
                2026-10-01): the Braille spinner replaces the brain icon
                WHILE STREAMING ONLY — motion is the signal, so a finished
                row carries no icon at all, just text + chevron. Size:
                the component default (h-3) — IDENTICAL to the placeholder
                spinner (owner, 2026-10-02): the handoff between the two
                states must be visually seamless, one size everywhere. */}
            {isStreaming && <BrailleSpinner label={uiText("Thinking")} />}
            {getThinkingMessage ? getThinkingMessage(isStreaming) : defaultGetThinkingMessage(isStreaming, uiText)}
            <ChevronDownIcon
              className={cn(
                "size-4 transition-transform ease-[var(--lh-ease-apple)] motion-reduce:transition-none",
                isOpen ? "rotate-180" : "rotate-0"
              )}
            />
          </>
        )}
      </CollapsibleTrigger>
    );
  }
);

export type ReasoningContentProps = ComponentProps<
  typeof CollapsibleContent
> & {
  children: string;
  progressive?: boolean;
  /** Defer off-screen Streamdown parsing for settled historical traces. */
  deferOffscreen?: boolean;
};

// Shares message.tsx's Streamdown config (math delimiters, dark mermaid,
// remark-breaks) — reasoning renders the same contract as message text.

/** Repairs unfinished Markdown only while the thinking streams (see MessageResponse). */
function ReasoningMarkdown({ children, revealing }: { children: string; revealing: boolean }) {
  const { isStreaming } = useReasoning();
  const partial = isStreaming || revealing;
  return (
    <Streamdown components={mdComponents} plugins={streamdownPlugins} rehypePlugins={streamdownRehypePlugins} remend={streamdownRemend} mode={partial ? "streaming" : "static"} parseIncompleteMarkdown={partial}>
      {prepareMarkdownMath(children)}
    </Streamdown>
  );
}

// Presentation only. Real deltas render immediately. A second delta, a
// rollback, a manual collapse or a hidden document ends a one-shot reveal.
// The transcript, prose, question and submit affordance never wait on it.
function useTraceReveal(text: string, enabled: boolean) {
  const previous = useRef<{ text: string; enabled: boolean } | undefined>(undefined);
  // undefined waits for the first nonempty block, null shows settled text.
  // Streamdown may retain its initial parse for a frame, so never seed it
  // with the complete block and then replace it with a shorter prefix.
  const [prefix, setPrefix] = useState<{ source: string; value: string } | null>();
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = { text, enabled };
    // A StrictMode effect replay sees identical input. It must be able to
    // restart the cancelled first frame, unlike a new delta or a reopen.
    if (!enabled || (prior?.text && (!prior.enabled || prior.text !== text)) ||
        text.length < 16 || document.hidden || typeof Intl.Segmenter !== "function" ||
        typeof requestAnimationFrame !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setPrefix(text ? null : undefined);
      return;
    }
    const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
    const duration = Math.min(560, 160 + text.length * 3);
    const frames = Math.min(14, Math.ceil(duration / 34));
    const start = performance.now();
    let frame = 0;
    let shown = 0;
    const advance = (now: number) => {
      const step = 1 + Math.floor((now - start) / duration * frames);
      if (step >= frames || document.hidden) {
        setPrefix(null);
        return;
      }
      if (step > shown) {
        shown = step;
        const end = segments.containing(Math.floor(text.length * step / frames));
        if (end) setPrefix({ source: text, value: text.slice(0, end.index + end.segment.length) });
      }
      frame = requestAnimationFrame(advance);
    };
    advance(start);
    return () => cancelAnimationFrame(frame);
  }, [enabled, text]);
  if (prefix === undefined && enabled && text.length >= 16) return "";
  return prefix?.source === text && enabled ? prefix.value : text;
}

export const ReasoningContent = memo(
  ({ className, children, progressive = false, deferOffscreen = false, ...props }: ReasoningContentProps) => {
    const { isOpen } = useReasoning();
    const shown = useTraceReveal(children, progressive && isOpen);
    const [hydrated, setHydrated] = useState(!deferOffscreen);
    const wrapperRef = useRef<HTMLDivElement>(null);
    const hydrate = useCallback(() => setHydrated(true), []);
    const shouldDefer = deferOffscreen && !progressive && !hydrated;

    useEffect(() => {
      if (!shouldDefer || !isOpen) return;
      const el = wrapperRef.current;
      if (!el || typeof IntersectionObserver !== "function") {
        setHydrated(true);
        return;
      }
      const root = el.closest('[role="log"]')?.firstElementChild ?? null;
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer.disconnect();
            setHydrated(true);
          }
        },
        { root, rootMargin: "120% 0px" }
      );
      observer.observe(el);
      const findEvent = kbdEventForAction("find");
      const onFind = () => {
        observer.disconnect();
        setHydrated(true);
      };
      window.addEventListener(findEvent, onFind, true);
      window.addEventListener("hashchange", onFind);
      return () => {
        observer.disconnect();
        window.removeEventListener(findEvent, onFind, true);
        window.removeEventListener("hashchange", onFind);
      };
    }, [shouldDefer, isOpen]);

    return (
      <CollapsibleContent
        className={cn(
          "mt-4 text-sm",
          "data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 text-muted-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
          className
        )}
        {...props}
      >
        <div
          ref={wrapperRef}
          onPointerDown={shouldDefer ? hydrate : undefined}
          onFocus={shouldDefer ? hydrate : undefined}
        >
          {shouldDefer ? (
            <div className="whitespace-pre-wrap break-words">{shown}</div>
          ) : (
            <ReasoningMarkdown revealing={shown !== children}>{shown}</ReasoningMarkdown>
          )}
        </div>
      </CollapsibleContent>
    );
  }
);

Reasoning.displayName = "Reasoning";
ReasoningTrigger.displayName = "ReasoningTrigger";
ReasoningContent.displayName = "ReasoningContent";
