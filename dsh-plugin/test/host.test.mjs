import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import * as plugin from '../index.js'
import { courseParts, prepare } from '../skill/course.mjs'

const runtime = createRequire(fs.existsSync(new URL('../node_modules/@deepseek-ai/dsh-skill',import.meta.url))
  ? import.meta.url : new URL('../../runtime/dsh/package.json', import.meta.url))
const load = name => import(pathToFileURL(runtime.resolve('@deepseek-ai/' + name)).href)

test('rc.4 Cordis: bundled discovery, invocation, shadowing, disposal', async t => {
  const { Context } = await load('cordis')
  const { SkillRegistry, renderSkillContent } = await load('dsh-skill')
  const ctx = new Context()
  const registry = ctx.plugin(SkillRegistry)
  t.after(() => registry.dispose())
  await registry.await()
  const mount = ctx.plugin(plugin)
  await mount.await()
  const [summary] = await ctx.skills.list()
  assert.equal(summary.name, 'learnharness')
  assert.equal(summary.path, undefined)
  assert.equal(summary.source, 'bundled')
  assert.ok(summary.invocation.userInvocable && summary.invocation.modelInvocable)
  const skill = await ctx.skills.get(summary.name)
  const instructions = renderSkillContent(skill)
  assert.match(instructions, /course\.mjs/u)
  assert.ok(instructions.includes(skill.resourceBase.path))
  // A question header in a tool preamble can take the live answer slot.
  assert.match(instructions, /调用工具前和调用之间[^。]*不输出题头或题目草案/u)
  assert.match(instructions, /只在该轮最后一条完整回复的末尾给出一道题/u)
  assert.ok(fs.existsSync(path.join(skill.resourceBase.path, 'course.mjs')))
  const remove = ctx.skills.register({ name: summary.name, description: 'local', source: 'runtime', content: 'override' })
  assert.equal((await ctx.skills.get(summary.name)).content, 'override')
  remove()
  assert.equal((await ctx.skills.get(summary.name)).provider, plugin.name)
  await mount.dispose()
  assert.equal(await ctx.skills.get(summary.name), undefined)
})

function workspace(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lh-course-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

test('CLI creates in cwd, reopens without changing notes and never overwrites', t => {
  const root = workspace(t)
  const dir = '学习/课程/函数与极限'
  const { notes, progress } = JSON.parse(execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../skill/course.mjs'), 'create', dir], { cwd: root, encoding: 'utf8' }))
  const file = path.join(root, notes)
  fs.appendFileSync(file, '用户笔记')
  assert.equal(prepare('check', dir, root).progress, progress)
  for (const action of ['create', 'adopt']) assert.throws(() => prepare(action, dir, root))
  assert.match(fs.readFileSync(file, 'utf8'), /用户笔记$/u)
  fs.writeFileSync(path.join(root, progress), 'not a course')
  assert.throws(() => prepare('check', dir, root))
})

test('an existing desktop note requires explicit adoption; managed blocks are untouched', t => {
  const root = workspace(t)
  const dir = 'DSHLearn/Python'
  fs.mkdirSync(path.join(root, dir), { recursive: true })
  assert.throws(() => prepare('adopt', dir, root))
  const note = path.join(root, dir, '课堂笔记.md')
  const content = '<!-- DSHLearn:begin -->\n第一课\n<!-- DSHLearn:end -->\n个人心得'
  fs.writeFileSync(note, content)
  assert.throws(() => prepare('create', dir, root))
  assert.throws(() => prepare('check', dir, root))
  prepare('adopt', dir, root)
  assert.equal(fs.readFileSync(note, 'utf8'), content)
  assert.throws(() => prepare('check', 'DSHLearn/python', root))
})

test('refuse redirects, hard links and partial state', t => {
  const root = workspace(t)
  const other = workspace(t)
  fs.symlinkSync(other, path.join(root, 'out'), 'junction')
  assert.throws(() => prepare('create', 'out/test', root))
  assert.deepEqual(fs.readdirSync(other), [])
  const files = prepare('create', 'DSHLearn/test', root)
  fs.linkSync(path.join(root, files.progress), path.join(other, 'hardlink'))
  assert.throws(() => prepare('check', files.directory, root))
  assert.throws(() => prepare('check', 'unknown/dir', root))
  assert.ok(!fs.existsSync(path.join(root, 'unknown')))
})

test('reject unsafe and private directory names before writing', () => {
  for (const dir of ['', 'Math', '../escape', 'a/../escape', '/a/b', 'C:/a/b', 'a/b\\c', 'a//b', 'a/.git', '.DSHLearn/b', 'a/node_modules', 'a/CON.txt', 'a/auth.json', 'a/file.pem', 'a/x-credentials.json', 'a/尾.', 'a/\0', 'a/ b', 'a/' + '课'.repeat(65)]) {
    assert.throws(() => courseParts(dir), undefined, JSON.stringify(dir))
  }
})
