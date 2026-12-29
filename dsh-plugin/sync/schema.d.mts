export type Channel = "desktop" | "plugin" | "notes";
export type Row = {
  id: string; time: number; who: "user" | "teacher"; text: string;
  tag?: "question" | "answer" | "side" | "feedback" | "note";
  channel?: Channel;
};
export type Review = { time: number; outcome: "independent" | "assisted" | "skipped" | "incorrect"; answer?: string };
export type Attempt = {
  id: string; time: number; question: string; options?: string[]; answer?: string;
  confidence?: number; feedback?: string; topic?: string; context?: string; multiple?: boolean;
  grade: "correct" | "incorrect" | "unknown" | "assisted" | "skipped" | "ungraded" | "weak";
  review?: Review; channel?: Channel;
};
export type Mastery = { name: string; time: number; correct: boolean | null; dontKnow?: boolean; confidence?: number; weak?: boolean; detail?: string };
export type Plan = {
  nodes: { id: string; title: string; summary?: string; status: "current" | "visited" | "upcoming" }[];
  edges: { from: string; to: string }[];
};
export type Content = {
  rows: Row[]; attempts: Attempt[]; mastery: Mastery[]; plan?: Plan; progress?: string;
};
export type Submission = Content & {
  /** Host-only confirmed native answers. Never included in the public payload. */
  draftReceipts?: string[];
  /** Host-only replay hints. Never sent to the teacher or the renderer. */
  projection?: 1 | 2 | 3;
  detached?: { original: string; attempt: string }[];
  ignoredReviews?: { id: string; review: Review; verdict: string; shared: boolean }[];
  legacyReviews?: { id: string; review: Review }[];
  /** Last explicit evidence for each field. Zero denotes unknown legacy time. */
  planTime?: number; progressTime?: number;
  channel: Channel; source: string; directory: string; title: string;
  kind?: "teach" | "practice"; revision: number; updated: number;
  reviews?: { id: string; review: Review }[];
};
export type Summary = {
  id: string; title: string; directory: string; updated: number; kind: "teach" | "practice";
  channels: Channel[]; version: string;
};
/** Verified file content changed with an earlier or unchanged timestamp. */
export type NoteRecovery = Partial<Record<"note" | "progress", "older" | "same">>;
export type History = Content & Summary & { reviews: Record<string, Review>; noteRecovery?: NoteRecovery };
