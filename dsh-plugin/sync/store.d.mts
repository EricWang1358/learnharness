import type { History, Review, Submission, Summary } from "./schema.mjs";

export interface Book {
  byPath(directory: string): string | undefined;
  bySource(source: string): string | undefined;
  list(): Summary[];
  scanNotes(output?: string, onFailure?: () => void): Submission[];
  refreshNotes(id: string, directory: string): void;
  reviews(id: string): Record<string, Review>;
  corrections(id: string): { serial: number; action: "pending" | "correct" | "undo" | "keep";
    time: number; question: string; alternate: string; answer?: string }[];
  decide(id: string, version: string, serial: number, decision: "correct" | "keep" | "undo"): void;
  publish(snap: Submission, target?: string): string;
  version(id: string): string | undefined;
  view(id: string, exclude?: string): History | undefined;
  review(id: string, key: string, value: Review, expected?: number | null): Review;
}
export function digest(value: string): string;
export function workspaceKey(root: string): string;
export function privateDirectory(): string;
export function withBook<T>(root: string, callback: (book: Book) => T, base?: string): T;
export function scanNotes(root: string, output?: string, onFailure?: () => void): Submission[];
