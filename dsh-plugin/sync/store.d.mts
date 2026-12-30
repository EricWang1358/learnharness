import type { Attempt, History, Review, Submission, Summary } from "./schema.mjs";
import type { DraftCommand, DraftList, DraftMutation, DraftNative, DraftResult } from "./answer-drafts.mjs";

export const reviewBatchSize: number;
export function checkWriter(root: string, base?: string): void;
type SearchSpace = { id: string; root: string };
export function classroomSearch(spaces: SearchSpace[], request: Record<string, unknown>, base?: string,
  signal?: AbortSignal, resolveTarget?: (anchor: { space: SearchSpace; source: string;
    channel: "desktop" | "plugin"; row: import("./schema.mjs").Row }) => unknown): Promise<unknown>;
export function learningHeatmap(root: string, base?: string): {
  today: string; zone: string; ignored: number;
  hours: { day: string; hour: number; channel: "desktop" | "plugin"; total: number; correct: number; ungraded: number }[];
};
export function allLearningHeatmap(roots: string[], base?: string, signal?: AbortSignal):
  Promise<ReturnType<typeof learningHeatmap> & { unavailable: number }>;
export function validReview(value: unknown): value is Review;

export interface Book {
  byPath(directory: string): string | undefined;
  bySource(source: string): string | undefined;
  drafts(id: string, command: { op: "list" }, native?: DraftNative): DraftList;
  drafts(id: string, command: DraftMutation, native?: DraftNative): DraftResult;
  drafts(id: string, command: DraftCommand, native?: DraftNative): DraftList | DraftResult;
  finishDraft(id: string, source: string, occurrence: string): number;
  list(): Summary[];
  scanNotes(output?: string, onFailure?: () => void): Submission[];
  noteIndex(output: string): Map<string, string>;
  publishNoteBatch(directories: string[]): Map<string, string | null>;
  refreshNotes(id: string, directory: string): void;
  reviews(id: string): Record<string, Review>;
  reviewState(id: string, local: Record<string, Review>, bindings?: Record<string, string>): { reviews: Record<string, Review>; revoked: string[] };
  retestSnapshot(id: string, exclude: string): { questions: Attempt[]; resolve(local: Record<string, Review>, bindings?: Record<string, string>): ReturnType<Book["reviewState"]> };
  deliverReviews(id: string, items: { key: string; value: Review; binding?: string }[]): Map<string, Review | undefined>;
  deliverReview(id: string, key: string, value: Review, binding?: string): Review | undefined;
  corrections(id: string): { serial: number; action: "pending" | "correct" | "undo" | "keep";
    time: number; question: string; alternate: string; answer?: string }[];
  decide(id: string, version: string, serial: number, decision: "correct" | "keep" | "undo"): void;
  publish(snap: Submission, target?: string): string;
  desktopIndex(): Map<string, { course: string; hash: string; revision: number }>;
  publishDesktop(snap: Submission, target?: string): { course: string; hash?: string };
  publishPlugin(snap: Submission, previousHash?: string, replacedHash?: string): { course: string; hash?: string };
  pluginMatches(source: string, hash?: string): boolean;
  checkPluginPage(items: { snap: Submission; hash?: string }[]): ("new" | "confirmed" | "stored")[];
  batchPlugins(run: (batch: Pick<Book, "publishPlugin"> & { afterCommit(fn: () => void): void }) => void): void;
  version(id: string): string | undefined;
  view(id: string, exclude?: string, owner?: string | true, options?: { forLesson?: boolean }): (History & { reopened?: Attempt[] }) | undefined;
  review(id: string, key: string, value: Review, expected?: number | null): Review;
}
export function digest(value: string): string;
export function pluginReplayMatches(snap: Submission, hash: string): boolean;
export function exerciseVersion(attempt: Attempt): string;
export function workspaceKey(root: string): string;
export function noteSource(directory: string): string;
export function noteFolder(root: string, relative: string): string | undefined;
export function privateDirectory(): string;
export function withBook<T>(root: string, callback: (book: Book) => T, base?: string): T;
export function scanNotes(root: string, output?: string, onFailure?: () => void): Submission[];
