import type { ReactNode } from "react";
import type { DraftCommand, DraftRow, DraftValue } from "../sync/answer-drafts.mjs";
export type SharedValue = DraftValue;
export type DraftRpc = (command: DraftCommand) => Promise<unknown>;
export type AnswerWriter = {
  park(value: DraftValue, rpc: DraftRpc, accepts: (row: DraftRow) => boolean): boolean;
  prepareClose(): Promise<boolean>;
  stop(): void;
};
type DraftBase = Pick<DraftRow, "id" | "rev">;
export type AnswerLifetime = {
  resume?: AnswerWriter;
  accepts?: (row: DraftRow) => boolean;
  readonly dirty?: boolean;
  pendingBase?: (value: DraftValue) => DraftBase | undefined;
  advance?: (before: DraftRow, after: DraftRow) => void;
  enter(link: AnswerWriter): void;
  leave(link: AnswerWriter): boolean;
};
export function useAnswerExchange(options: {
  scope: string;
  peerScope?: string;
  enabled: boolean;
  docked?: boolean;
  preferPeer?: boolean;
  rpc: DraftRpc;
  lifetime?: AnswerLifetime;
  liveSave?: boolean;
  native?: string;
  value?: SharedValue;
  replace: (value: SharedValue | undefined) => void;
  submit: (value: SharedValue) => Promise<boolean | void> | boolean | void;
  paused?: boolean;
  reviewLocal?: boolean;
  privateInput?: boolean;
  onSynced?: (value: SharedValue, rev: string) => void;
}): { panel: ReactNode; answering: boolean; blocked: boolean; reviewing: boolean; receipt: boolean; editBase(): DraftBase | undefined; holdInput(): () => void; claim(value?: SharedValue): Promise<boolean>; release(): void; prepareClose(): Promise<boolean> };
