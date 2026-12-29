import type { ReactNode } from "react";
import type { DraftCommand, DraftRow, DraftValue } from "../sync/answer-drafts.mjs";
export type SharedValue = DraftValue;
export type DraftRpc = (command: DraftCommand) => Promise<unknown>;
export type AnswerWriter = {
  park(value: DraftValue, rpc: DraftRpc, accepts: (row: DraftRow) => boolean): boolean;
  prepareClose(): Promise<boolean>;
  stop(): void;
};
export type AnswerLifetime = {
  resume?: AnswerWriter;
  accepts?: (row: DraftRow) => boolean;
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
  native?: string;
  value?: SharedValue;
  replace: (value: SharedValue | undefined) => void;
  submit: (value: SharedValue) => Promise<boolean | void> | boolean | void;
  paused?: boolean;
  reviewLocal?: boolean;
  privateInput?: boolean;
  onSynced?: (value: SharedValue, rev: string) => void;
}): { panel: ReactNode; answering: boolean; blocked: boolean; reviewing: boolean; receipt: boolean; claim(value?: SharedValue): Promise<boolean>; release(): void; prepareClose(): Promise<boolean> };
