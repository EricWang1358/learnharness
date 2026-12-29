import type { ReactNode } from "react";
import type { DraftCommand, DraftValue } from "../sync/answer-drafts.mjs";
export type SharedValue = DraftValue;
export function useAnswerExchange(options: {
  scope: string;
  peerScope?: string;
  enabled: boolean;
  docked?: boolean;
  preferPeer?: boolean;
  rpc: (command: DraftCommand) => Promise<unknown>;
  native?: string;
  value?: SharedValue;
  replace: (value: SharedValue | undefined) => void;
  submit: (value: SharedValue) => Promise<boolean | void> | boolean | void;
  paused?: boolean;
  reviewLocal?: boolean;
  privateInput?: boolean;
  onSynced?: (value: SharedValue, rev: string) => void;
}): { panel: ReactNode; answering: boolean; blocked: boolean; reviewing: boolean; receipt: boolean; claim(value?: SharedValue): Promise<boolean>; release(): void; prepareClose(): Promise<boolean> };
