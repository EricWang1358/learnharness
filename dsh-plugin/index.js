import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { installSync } from './sync/host.mjs'

export const name = 'dsh-learnharness'
export const inject = ['skills']
const locator = new URL('./skill/SKILL.md', import.meta.url)
const skill = {
  name: 'learnharness',
  description: 'LearnHarness 学习课堂：在独立学习目录中开课、续学、整理课堂笔记和复测错题。',
  provider: name,
  source: 'bundled',
  resourceBase: { kind: 'directory', path: fileURLToPath(new URL('./skill/', import.meta.url)) },
  invocation: { modelInvocable: true, userInvocable: true },
}

export function apply(ctx) {
  ctx.inject?.(['workspaceRegistry', 'connection'], installSync)
  ctx.skills.registerProvider(() => ({
    name,
    // rc.4 BUNDLED_SKILL_RANK: user and workspace skills take precedence.
    async list() { return [{ ...skill, rank: 600, locator }] },
    async get() { return { ...skill, content: await readFile(locator, 'utf8') } },
  }))
}
