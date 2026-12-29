import type { ReactNode } from "react";
import type { DraftCommand, DraftValue } from "../sync/answer-drafts.mjs";
export type SharedValue = DraftValue;
export function useAnswerExchange(options: {
  scope: string;
  enabled: boolean;
  rpc: (command: DraftCommand) => Promise<unknown>;
  native?: string;
  value?: SharedValue;
  replace: (value: SharedValue | undefined) => void;
  submit: (value: SharedValue) => Promise<boolean | void> | boolean | void;
  paused?: boolean;
  privateInput?: boolean;
  onSynced?: (value: SharedValue, rev: string) => void;
}): { panel: ReactNode; blocked: boolean; claim(value?: SharedValue): Promise<boolean>; release(): void };
