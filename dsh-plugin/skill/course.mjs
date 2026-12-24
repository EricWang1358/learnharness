import fs from 'node:fs'
import path from 'node:path'

const marker = '<!-- learnharness:course:v1 -->'
const notes = '课堂笔记.md'
const progress = '学习进度.md'
const privateName = /^(?:node_modules|.*-credentials\.json|auth\.json|.*\.(?:pem|key|pfx))$/iu
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu

function check(ok, message) {
  if (!ok) throw new Error(message)
}

export function courseParts(directory) {
  check(typeof directory === 'string' && directory.length < 1390, '课程目录无效')
  const parts = directory.split('/')
  check(parts.length >= 2 && [...parts.at(-1)].length <= 64 && parts.every(part =>
    part && part.length <= 200 && part === part.trim() && !part.startsWith('.') && !part.endsWith('.') &&
    !/[<>:"\\|?*\x00-\x1f\x7f]/u.test(part) && !device.test(part) && !privateName.test(part)),
  '请使用可见的相对输出目录和单段课程名')
  return parts
}

function inspect(file, directory) {
  const stat = fs.lstatSync(file)
  check(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    path.relative(fs.realpathSync.native(file), file) === '', '不能使用链接或特殊文件')
  return stat
}

function text(file) {
  check(inspect(file, false).size <= 2 * 1024 * 1024, '文件超过 2 MiB')
  const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file))
  check(!value.includes('\0'), '需要 UTF-8 文本')
  return value
}

// No arbitrary root argument in the CLI. Never overwrite, repair, rename or
// delete existing files. A partial initialization is left for human review.
export function prepare(action, directory, root = process.cwd()) {
  check(['create', 'check', 'adopt'].includes(action), '操作应为 create、check 或 adopt')
  const parts = courseParts(directory)
  check(path.isAbsolute(root) && !root.startsWith('\\\\') && root !== path.parse(root).root, '请选择本地学习工作区')
  let current = root
  inspect(current, true)
  for (const [i, part] of parts.entries()) {
    const target = path.join(current, part)
    const matches = fs.readdirSync(current).filter(name => name.toLowerCase() === part.toLowerCase())
    check(!matches.length || (matches.length === 1 && matches[0] === part), '存在大小写冲突的路径')
    if (action === 'create' && (i === parts.length - 1 || !matches.length)) {
      fs.mkdirSync(target, { mode: 0o700 })
    }
    inspect(target, true)
    current = target
  }
  const note = path.join(current, notes)
  const record = path.join(current, progress)
  const exclusive = { flag: 'wx', mode: 0o600 }
  if (action === 'create') fs.writeFileSync(note, '# 课堂笔记\n', exclusive)
  text(note)
  if (action !== 'check') {
    fs.writeFileSync(record, `${marker}\n# 学习进度\n\n## 目标与计划\n\n## 学习记录\n\n## 待复测\n`, exclusive)
  }
  check(text(record).split(/\r?\n/u, 1)[0] === marker, '不是已关联课程，请先确认目录')
  return { directory, notes: `${directory}/${notes}`, progress: `${directory}/${progress}` }
}

if (import.meta.main) {
  try {
    const [, , action, directory] = process.argv
    check(process.argv.length === 4, '用法：node course.mjs create|check|adopt 相对课程目录')
    console.log(JSON.stringify(prepare(action, directory)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
