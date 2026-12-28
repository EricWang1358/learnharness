import type { PluginFrontendContext } from "learnharness-plugin-api";
import { type createDocuments, type NoteDocument, TIMEOUT_MESSAGE } from "./documents.ts";
import { t } from "./locale.ts";

type Context = Pick<PluginFrontendContext, "ui" | "signal">;
type Choice = "retry" | "cancel" | "discard";

async function recover({ ui, signal }: Context, drafts: ReturnType<NoteDocument["draft"]>[], closing: boolean) {
  let choose!: (choice: Choice) => void;
  const answer = new Promise<Choice>(resolve => { choose = resolve; });
  const cancel = () => choose("cancel");
  const title = t("Notes are still unsaved");
  const dialog = ui.openDialog({ title, onClose: cancel, content(container, child) {
    const doc = container.ownerDocument;
    const body = doc.createElement("div"); body.className = "lh-session-notes-recovery";
    const heading = doc.createElement("h2"); heading.textContent = title;
    const help = doc.createElement("p");
    help.textContent = closing ? t("Copy your drafts or retry saving. Cancel keeps the window open.")
      : t("Copy anything you want to keep. Discarding removes the drafts shown below.");
    body.append(heading, help);
    for (const draft of drafts) {
      const label = doc.createElement("label");
      label.textContent = draft.id;
      const source = doc.createElement("textarea"); source.readOnly = true; source.value = draft.text;
      label.append(source);
      const status = doc.createElement("p"); status.setAttribute("role", "status");
      status.textContent = draft.conflict ? t("The saved note changed. Retry checks the original version again.")
        : draft.timedOut ? t(TIMEOUT_MESSAGE) : draft.additionsOnly ? t("Could not open notes.") : t("Could not save notes.");
      if (draft.additionsOnly) status.textContent += " " + t("Only the pending additions are shown.");
      const controls = doc.createElement("div"); controls.className = "lh-session-notes-controls";
      body.append(label, status, controls);
      ui.mountButton(controls, { label: t("Copy draft"), variant: "outline", size: "sm", async onClick() {
        try {
          await doc.defaultView!.navigator.clipboard.writeText(draft.text);
          if (!child.aborted) status.textContent = t("Draft copied.");
        } catch {
          if (child.aborted) return;
          source.focus(); source.select();
          status.textContent = t("Clipboard access was unavailable. Select and copy the draft above.");
        }
      } }, { signal: child });
    }
    const actions = doc.createElement("div"); actions.className = "lh-session-notes-controls";
    body.append(actions); container.append(body);
    ui.mountButton(actions, { label: t("Cancel"), variant: "outline", onClick: cancel }, { signal: child });
    ui.mountButton(actions, { label: t("Retry save"), onClick: () => choose("retry") }, { signal: child });
    if (!closing) ui.mountButton(actions, { label: t("Discard drafts and disable"), variant: "destructive",
      onClick: () => choose("discard") }, { signal: child });
    return () => body.remove();
  } }, { signal });
  // User dismissal calls onClose. Forced teardown only aborts the activation.
  signal.addEventListener("abort", cancel, { once: true });
  try { return signal.aborted ? "cancel" : await answer; }
  finally { signal.removeEventListener("abort", cancel); dialog.dispose(); }
}

export async function prepareNotesDisable(ctx: Context, notes: ReturnType<typeof createDocuments>, closing = false) {
  let retry = false;
  while (!ctx.signal.aborted) {
    const { drafts, confirm } = await notes.prepareDisable(retry);
    if (ctx.signal.aborted) break;
    if (!drafts.length) return confirm;
    const choice = await recover(ctx, drafts, closing);
    if (choice === "cancel") break;
    if (choice === "discard") return confirm;
    retry = true;
  }
  return false as const;
}
