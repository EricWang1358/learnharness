import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { byteLength, LIMITS, normalizePack } from './pack.js'
import { fresh, isProgress, stale, StudyError } from './practice.js'
import { sample } from './sample.js'

const PREFIX = /^[a-f0-9]{64}$/
const MAX_DECKS = 12
const MAX_TOTAL = 6 * LIMITS.bytes
const PROGRESS_LIMIT = 2 * LIMITS.bytes
const sha = text => createHash('sha256').update(text).digest('hex')
const copy = value => structuredClone(value)
const damaged = () => new StudyError('本机记录损坏，原文件已保留。', 'Could not read local data. Original kept.')
const noSpace = () => new StudyError('最多 12 份，共 6 MiB。请先移除旧题单。', 'Limit reached. Remove an older pack.')
const cannotWrite = () => new StudyError('未能保存，请检查存储空间后重试。', 'Check device storage and try again.')

export function studyRoot() {
  const home = process.env.DSH_HOME?.trim()
  const base = !home ? join(homedir(), '.dsh') : home === '~' ? homedir()
    : /^~[\\/]/.test(home) ? join(homedir(), home.slice(2)) : home
  // Never put student records in the active project's current directory.
  if (!isAbsolute(base)) throw new StudyError('DSH_HOME 须为绝对路径。', 'Use an absolute DSH_HOME.')
  return join(base, 'dsh-go', 'learnh')
}

function readJson(path, cap) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > cap) throw damaged()
  return JSON.parse(readFileSync(path, 'utf8'))
}

function write(root, path, text) {
  // Sync and replace on the same filesystem. A partial write cannot become
  // the last good snapshot, even when the app is suspended or out of space.
  const temp = join(root, '.' + randomUUID() + '.tmp')
  let created = false
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (!lstatSync(root).isDirectory()) throw damaged()
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true })
    created = true
    renameSync(temp, path)
  } catch {
    if (created || existsSync(temp)) { try { unlinkSync(temp) } catch { /* Keep previous snapshot intact. */ } }
    throw cannotWrite()
  }
}

/** One immutable content file per user import. Ordinary navigation only
 * rewrites its compact progress. No desktop IDs, account or sync endpoint. */
export class Library {
  constructor(root = studyRoot()) {
    this.root = root
    this.cache = new Map()
  }

  path(id, type) {
    if (typeof id !== 'string' || (id !== 'demo' && !PREFIX.test(id))) throw stale()
    return join(this.root, id + '.' + type + '.json')
  }

  ids() {
    if (!existsSync(this.root)) return []
    if (!lstatSync(this.root).isDirectory()) throw damaged()
    return readdirSync(this.root).filter(name => /^[a-f0-9]{64}\.pack\.json$/.test(name)).map(name => name.slice(0, 64))
  }

  pack(id) {
    if (id === 'demo') return sample
    const path = this.path(id, 'pack')
    if (!existsSync(path)) throw stale()
    if (!this.cache.has(id)) {
      const pack = normalizePack(readJson(path, LIMITS.bytes))
      if (sha(JSON.stringify(pack)) !== id) throw damaged()
      this.cache.set(id, pack)
    }
    return this.cache.get(id)
  }

  open(id) {
    const pack = this.pack(id)
    const path = this.path(id, 'progress')
    let progress
    try {
      progress = existsSync(path) ? readJson(path, PROGRESS_LIMIT) : fresh(pack)
      if (!isProgress(progress, pack)) throw damaged()
    } catch { throw damaged() }
    return { id, pack, progress }
  }

  list() {
    const ids = this.ids()
    const decks = []
    let unreadable = Math.max(0, ids.length - MAX_DECKS)
    for (const id of [...ids.slice(0, MAX_DECKS), 'demo']) {
      try { decks.push(this.open(id)) } catch { unreadable++ }
    }
    return { decks: decks.sort((a, b) => b.progress.updated - a.progress.updated), unreadable }
  }

  add(input) {
    const pack = normalizePack(input)
    const serialized = JSON.stringify(pack)
    const id = sha(serialized)
    const path = this.path(id, 'pack')
    if (existsSync(path)) { this.open(id); return { id, duplicate: true } }
    const ids = this.ids()
    if (ids.length >= MAX_DECKS) throw noSpace()
    const size = ids.reduce((sum, key) => sum + lstatSync(this.path(key, 'pack')).size, 0)
    if (size + byteLength(serialized) > MAX_TOTAL) throw noSpace()
    write(this.root, path, serialized)
    this.cache.set(id, pack)
    return { id, duplicate: false }
  }

  change(id, revision, edit) {
    const { pack, progress } = this.open(id)
    if (progress.revision !== revision) throw stale()
    const changed = copy(progress)
    edit(changed, pack)
    changed.updated = Date.now()
    changed.revision = randomUUID()
    if (!isProgress(changed, pack)) throw damaged()
    const text = JSON.stringify(changed)
    if (byteLength(text) > PROGRESS_LIMIT) throw cannotWrite()
    write(this.root, this.path(id, 'progress'), text)
    return changed
  }

  remove(id, revision) {
    if (this.open(id).progress.revision !== revision) throw stale()
    const path = this.path(id, 'progress')
    if (existsSync(path)) unlinkSync(path)
    if (id !== 'demo') unlinkSync(this.path(id, 'pack'))
    this.cache.delete(id)
  }
}
