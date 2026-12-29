export type DraftCard = {
  stem: string; options: string[]; multi: boolean; confidence: boolean; canSkip: boolean; context?: string;
};
export type DraftValue = {
  text: string; thinking: string; picks: number[]; dontKnow: boolean; confidence: number; followup: string;
};
export type DraftNative = {
  source: string; occurrence: string; channel: "desktop" | "plugin"; card: DraftCard;
};
export type DraftRow = {
  id: string; rev: string | null; state: "empty" | "editing" | "queued" | "sending" | "closed";
  card: DraftCard; channel: DraftNative["channel"]; value?: DraftValue;
};
export type DraftList = { items: DraftRow[]; own?: DraftRow };
export type DraftMutation = {
  op: "save" | "queue" | "claim" | "cancel" | "release";
  id: string; base: string | null; value?: DraftValue; edited?: boolean; requeue?: boolean; original?: boolean;
};
export type DraftCommand = { op: "list" } | DraftMutation;
export type DraftResult = { ok: boolean; row: DraftRow };
export function bindDraftReceipts(snapshot: { source: string; rows: object[] },
  verify: (occurrence: string, card: DraftCard) => boolean): void;
