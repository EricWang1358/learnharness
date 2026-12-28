export type NoteCache = Map<string, { stamp: string; hash: string | null }>;
type NoteProbe = { directory: string; source: string; folder: string; stamp: string | null; bytes: number; empty: boolean };
export type NoteInspection = { seen: Set<string>; items: NoteProbe[] };
export function inspectNativeFiles(chat: string, side: string): Promise<string | null>;
export function inspectNotes(root: string, output: string, signal: AbortSignal | undefined, fail: () => void): Promise<NoteInspection>;
export function notePlan(inspection: NoteInspection, index: Map<string, string>, previous: NoteCache | undefined,
	force: boolean, fail: () => void): { next: NoteCache; dirty: NoteProbe[] };
export function noteBatches(dirty: NoteProbe[]): Generator<NoteProbe[]>;
export function confirmNotes(batch: NoteProbe[], results: Map<string, string | null>, next: NoteCache, fail: () => void): Promise<void>;
