export type StudyQuestion = {
  prompt: string
  context?: string
  after?: string
  choices?: string[]
  kind: 'single' | 'multiple' | 'write' | 'bank'
  key?: number[]
  hint?: string
  solution?: string
  recallFirst?: boolean
}
export type StudyMaterial = { title: string, text: string }
export type StudyPack = {
  format: typeof FORMAT
  version: typeof VERSION
  title: string
  questions: StudyQuestion[]
  materials: StudyMaterial[]
}
export const FORMAT: 'learnh.practice'
export const VERSION: 1
export const LIMITS: Readonly<{
  bytes: number, questions: number, materials: number, choices: number,
  title: number, text: number, questionBytes: number, response: number
}>
export class PackError extends Error {
  code: string
  index?: number
  explain(english?: boolean): string
}
export function normalizePack(input: unknown): StudyPack
export function byteLength(text: string): number
export function readPack(input: Uint8Array, filename: string): StudyPack
export function readingPages(text: string): string[]
export function optionText(choice: string, i: number): string
export function letter(index: number): string
