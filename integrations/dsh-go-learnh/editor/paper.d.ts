import type { StudyQuestion } from '../lib/pack.js'

type Row = { raw: string; number: number; section: string; warnings: string[] }
type ValidRow = Row & { item: StudyQuestion; error?: never }
export type PaperEntry = ValidRow | (Row & { item?: never; error: string })
export type Paper = { title: string; entries: PaperEntry[] }
export function parsePapers(source: string, filename?: string): Paper[]
export function paperQuestion(entry: ValidRow, useKeys?: boolean): StudyQuestion
