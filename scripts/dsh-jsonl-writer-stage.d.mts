export const DSH_JSONL_WRITER_DIRECTORY: "private-owned-jsonl-writer";
type DshJsonlWriterStage = Readonly<{ module: string; source: string; sha256: string; distribution: string }>;
export function stageDshJsonlWriter(appRoot: string, runtimeRoot: string): DshJsonlWriterStage;
export function inspectStagedDshJsonlWriter(runtimeRoot: string): DshJsonlWriterStage;
