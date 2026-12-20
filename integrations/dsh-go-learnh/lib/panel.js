import { createHash, randomUUID } from 'node:crypto'
import { Library, studyRoot } from './library.js'
import { GROUP_SIZE, locate, QUERY_LENGTH } from './locate.js'
import { PackError, readPack } from './pack.js'
import { advance, assess, current, questionText, recall, stale, startOver, startRound, StudyError, submit } from './practice.js'
import { changeSelection, orderSelection, selectQuestions } from './selection.js'
import { defaultTutor, explain, followUp, lesson, sameTutor, teachPage } from './tutor.js'
import { pageOf, render } from './views.js'
import { reviewMarker } from './review.js'

const tag = () => 'q' + randomUUID().replaceAll('-', '').slice(0, 16)
const refresh = () => ({ type: 'refresh', id: 'study' })
const toast = text => ({ type: 'toast', text: [...text].slice(0, 40).join('') })
const copyText = text => ({ type: 'copy', text })
const en = locale => locale?.startsWith('en')
const t = (locale, zh, english) => en(locale) ? english : zh
const why = (error, locale) => error instanceof PackError || error instanceof StudyError
  ? error.explain(en(locale))
  : t(locale, '操作未完成，请检查文件和本机存储。', 'Check the file and device storage.')

function reset(s) {
  s.screen = 'home'
  s.ticket = tag()
  s.rowsTicket = undefined
  s.form = tag()
  s.note = tag()
  s.ops = new Map()
  s.id = undefined
  s.revision = undefined
  s.start = 0
  s.lookup = ''
  s.pick = undefined
  s.offset = 0
  s.teacher = undefined
  s.comment = ''
  s.awaiting = false
}

function stateFor(s) {
  return {
    form: {},
    note: { [s.note]: s.comment || t(s.locale, '讲解会显示在这里。', 'Feedback will appear here.') },
  }
}
function publish(s) {
  for (const emit of s.listeners) emit(stateFor(s))
}

function navigate(s, screen, retainForm = false) {
  s.ticket = tag()
  s.rowsTicket = screen === 'pick' ? tag() : undefined
  s.screen = screen
  s.ops.clear()
  if (!retainForm) s.form = tag()
  if (screen === 'teacher') s.note = tag()
  if (screen !== 'locate') { s.lookup = ''; s.offset = 0 }
  if (screen !== 'pick') s.pick = undefined
  if (['home', 'overview', 'reading'].includes(screen)) s.comment = ''
  publish(s)
  return refresh()
}

function extractAnswer(values, suffix, q) {
  const choice = 'data.form.c' + suffix
  const text = 'data.form.t' + suffix
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some(k => k !== choice && k !== text) ||
      (!q.choices && choice in values)) throw stale()
  const answers = !q.choices ? [] : q.kind === 'multiple' ? values[choice] : [values[choice]]
  if (!Array.isArray(answers) || answers.some(x => typeof x !== 'string' || !/^[A-P]$/.test(x))) throw stale()
  return { selected: answers.map(a => a.charCodeAt(0) - 65), text: values[text] ?? '' }
}

// A short plain-text handoff, excluding answers, old chat, private file IDs
// and the questions themselves. No automatic writes to a desktop course.
export function reviewList(pack, progress, locale) {
  const groups = ['passed', 'review', 'helped', 'unrated', 'skipped', 'remaining']
  const labels = en(locale) ? ['Passed', 'Retry', 'Helped', 'Check', 'Skipped', 'New'] :
    ['独立通过', '需要再练', '借助提示', '待核对', '已跳过', '未做']
  const lines = [t(locale, 'LearnH 复习清单', 'LearnH review') + ' · ' + pack.title]
  groups.forEach((key, j) => {
    const ids = progress.results.flatMap((r, i) => (r?.outcome ?? 'remaining') === key ? [i + 1] : [])
    if (ids.length) lines.push(labels[j] + ' (' + ids.length + ')  ' + ids.join(', '))
  })
  const digest = createHash('sha256').update(JSON.stringify(pack)).digest('hex')
  lines.push(reviewMarker(digest, progress.results))
  return lines.join('\n')
}

function ask(ctx, s, library, deck) {
  const route = defaultTutor(ctx)
  if (!sameTutor(s.teacher, route)) {
    return [toast(t(s.locale, '模型设置有变，请重新确认。', 'Model changed. Please confirm again.')), refresh()]
  }
  if (s.busy || s.comment) return toast(t(s.locale, '本次讲解已请求。', 'Already requested.'))
  const i = current(deck.progress)
  const payload = lesson(deck.pack.questions[i], deck.progress.results[i])
  const ticket = s.ticket
  const language = s.locale
  return {
    pending: { label: t(language, '正在核对本题', 'Checking answer'), timeoutMs: 60000 },
    result: async signal => {
      if (s.busy || s.ticket !== ticket || signal.aborted) return
      s.busy = true
      try {
        const answer = await explain(route, payload, en(language), signal)
        if (signal.aborted || s.ticket !== ticket || s.id !== deck.id ||
          library.open(deck.id).progress.revision !== deck.progress.revision) return
        s.comment = answer
        publish(s)
        return { type: 'patch', id: 'study', data: { note: { [s.note]: answer } } }
      } catch {
        if (!signal.aborted && s.ticket === ticket) {
          return toast(t(language, '未收到讲解，请检查默认模型或网络。', 'Check the model or connection.'))
        }
      } finally { s.busy = false }
    },
  }
}

function act(ctx, s, library, event) {
  const v = event.value
  const op = v?.op
  const ticket = op === 'toggleItem' && s.screen === 'pick' ? s.rowsTicket : s.ticket
  if (!v || typeof op !== 'string' || !ticket || v.ticket !== ticket ||
    !s.ops.has(JSON.stringify([op, v.index]))) throw stale()
  const to = (screen, keep) => navigate(s, screen, keep)
  if (op === 'home') { reset(s); return to('home') }
  if (op === 'help') return to('help')
  if (op === 'pickFile') {
    s.awaiting = true
    return { type: 'pickFile', action: 'selected', maxFiles: 1 }
  }
  if (op === 'open') {
    const id = s.openIds[v.index]
    library.open(id)
    s.id = id
    s.start = 0
    return to('overview')
  }
  const deck = library.open(s.id)
  const { id, pack, progress: p } = deck
  if (p.revision !== s.revision) throw stale()
  const save = edit => {
    const changed = library.change(id, p.revision, edit)
    s.revision = changed.revision
    return changed
  }
  if (op === 'back') return to('overview')
  if (op === 'choose') {
    s.pick = selectQuestions(pack, p)
    return to('pick')
  }
  if (s.screen === 'pick') {
    const pick = s.pick
    if (op === 'toggleItem') {
      // Flutter can queue taps on different rows before the refresh arrives.
      // Only same-page row actions may survive a change. Keep them idempotent,
      // preserve an unfinished search and invalidate the old Start button.
      if (typeof v.checked !== 'boolean') throw stale()
      if (pick.selected.has(v.index) === v.checked) return
      changeSelection(pick, op, v.index)
      s.ticket = tag()
      return refresh()
    }
    if (op === 'beginPick') {
      const list = orderSelection(pick)
      save(draft => startRound(draft, list, pick.scope === 'review'))
      return to('study')
    }
    if (op === 'pickSearch') {
      const values = v.values, key = 'data.form.f' + s.form
      if (typeof values?.[key] !== 'string' || Object.keys(values).length !== 1) throw stale()
      s.pick = selectQuestions(pack, p, values[key], pick.scope)
    } else if (op === 'pickScope') {
      if (!['all', 'remaining', 'review'].includes(v.index)) throw stale()
      if (v.index === pick.scope) return
      s.pick = selectQuestions(pack, p, pick.query, v.index)
    } else if (op === 'resetQuery') s.pick = selectQuestions(pack, p, '', pick.scope)
    else changeSelection(pick, op, v.index)
    return to('pick', op !== 'pickSearch' && op !== 'resetQuery')
  }
  if (op === 'remove') return to('remove')
  if (op === 'confirmRemove') {
    library.remove(id, p.revision)
    reset(s)
    return to('home')
  }
  if (op === 'read') {
    s.reading = v.index
    return to('reading')
  }
  if (op === 'locate') return to('locate')
  if (s.screen === 'locate') {
    if (op === 'returnReading') return to('reading')
    if (op === 'lookupPrev' || op === 'lookupNext') {
      s.offset = Math.max(0, s.offset + (op === 'lookupNext' ? GROUP_SIZE : -GROUP_SIZE))
      return to('locate')
    }
    if (op === 'clearLookup') { s.lookup = ''; s.offset = 0; return to('locate') }
    let target = v.index
    if (op === 'lookup') {
      const key = 'data.form.f' + s.form
      const query = v.values?.[key]
      if (typeof query !== 'string' || Object.keys(v.values).length !== 1 || query.length > QUERY_LENGTH * 2 ||
          !query.isWellFormed() || [...query].length > QUERY_LENGTH || /[\u0000-\u001f\u007f]/u.test(query)) throw stale()
      const result = locate(pack.materials[s.reading].text, query)
      if (result.mode === 'page') {
        if (!result.rows.length) return toast(t(s.locale, '页码范围 1–', 'Page range 1–') + result.length)
        target = result.rows[0].page
      } else {
        s.lookup = query.trim()
        s.offset = 0
        return to('locate')
      }
    } else if (op !== 'jumpPage') throw stale()
    const { page, count } = pageOf(deck, s.reading)
    if (!Number.isInteger(target) || target < 0 || target >= count) throw stale()
    if (target !== page) save(draft => { draft.pages[s.reading] = target })
    return to('reading')
  }
  if (s.screen === 'reading') {
    const { page, count, excerpt } = pageOf(deck, s.reading)
    if (op === 'teach') return teachPage(excerpt, en(s.locale))
    if (op === 'copyPage') return copyText(excerpt)
    if (op === 'previousPage' || op === 'nextPage') {
      const target = page + (op === 'nextPage' ? 1 : -1)
      if (target < 0 || target >= count) throw stale()
      save(draft => { draft.pages[s.reading] = target })
      return to('reading')
    }
  }
  if (op === 'results') {
    if (s.screen !== 'inspect') s.start = 0
    return to('results')
  }
  if (op === 'copyResults') return copyText(reviewList(pack, p, s.locale))
  if (op === 'inspect') { s.index = v.index; return to('inspect') }
  if (op === 'listPrev' || op === 'listNext') {
    s.start = Math.max(0, s.start + (op === 'listNext' ? 8 : -8))
    return to('results')
  }
  if (op === 'study') return to('study')
  if (op === 'review' || op === 'restart' || op === 'remaining') {
    save(draft => startOver(draft, op === 'restart' ? 'all' : op))
    return to('study')
  }
  const i = s.screen === 'inspect' ? s.index : current(p)
  const q = pack.questions[i]
  switch (op) {
    case 'show':
      save(draft => { draft.run.shown = true })
      return to('study', true)
    case 'hint':
      save(draft => { draft.run.hinted = true })
      return to('study', true)
    case 'submit':
      save(draft => submit(draft, pack, extractAnswer(v.values, s.form, q)))
      return to('study')
    case 'recall':
      save(recall)
      return to('study')
    case 'skip':
      save(draft => submit(draft, pack, { skip: true }))
      return to('study')
    case 'missed':
    case 'passed':
      save(draft => assess(draft, pack, op === 'passed'))
      return to('study')
    case 'next': {
      const updated = save(advance)
      s.comment = ''
      return to(updated.run.phase === 'done' ? 'overview' : 'study')
    }
    case 'teacher': return to('teacher')
    case 'explain': return ask(ctx, s, library, deck)
    case 'discuss': return followUp(q, p.results[i], en(s.locale))
    case 'copyQuestion': {
      const value = questionText(q)
      if (value.length > 8000) return toast(t(s.locale, '本题超过复制上限，请从原文件复制。', 'Too long. Copy from the source file.'))
      return copyText(value)
    }
    default: throw stale()
  }
}

function selected(ctx, s, library, event) {
  const selection = event.value
  if (!s.awaiting || s.screen !== 'home') throw stale()
  s.awaiting = false
  if (selection?.status === 'cancelled') return
  if (selection?.status !== 'selected' || !Array.isArray(selection.files) || selection.files.length !== 1) {
    return toast(t(s.locale, '未读到文件，请重试。', 'Choose one file and retry.'))
  }
  const file = selection.files[0]
  const bytes = ctx.dshGo.readPickedFile(file.handle)
  const { id, duplicate } = library.add(readPack(bytes, file.name))
  s.id = id
  s.start = 0
  return [navigate(s, 'overview'), toast(duplicate ?
    t(s.locale, '已在题单中，保留原进度。', 'Already imported. Progress kept.') :
    t(s.locale, '已导入本机。', 'Imported on this host.'))]
}

/** Each panel session owns its navigation and temporary drafts. A revision
 * in the shared progress prevents two chat sessions scoring the same attempt. */
export function studyPanel(ctx, directory) {
  let storage
  const library = () => storage ??= new Library(directory ??
    (typeof ctx.dshHomePath === 'function' ? ctx.dshHomePath('dsh-go', 'learnh') : studyRoot()))
  const sessions = new Map()
  const session = (scope, locale) => {
    const key = scope?.sessionId || ''
    let s = sessions.get(key)
    if (!s) {
      s = { listeners: new Set() }
      reset(s)
      if (sessions.size >= 32) {
        for (const [k, old] of sessions) {
          if (!old.listeners.size && !old.busy) { sessions.delete(k); break }
        }
      }
    }
    sessions.delete(key)
    sessions.set(key, s)
    s.locale = locale ?? s.locale ?? 'zh'
    return s
  }
  const perform = handler => (scope, event) => {
    const s = session(scope, event?.locale)
    try { return handler(ctx, s, library(), event) } catch (error) {
      return [toast(why(error, s.locale)), refresh()]
    }
  }
  return {
    view(scope, caps = {}) {
      const s = session(scope, caps.locale)
      try {
        const source = library()
        const shelf = s.screen === 'home' ? source.list() : undefined
        const deck = s.id ? source.open(s.id) : undefined
        const ids = shelf?.decks.map(d => d.id)
        if (s.revision !== deck?.progress.revision || ids?.join() !== s.openIds?.join()) {
          s.ticket = tag()
          s.form = tag()
          if (s.revision !== undefined && s.revision !== deck?.progress.revision) {
            s.comment = ''
            if (s.screen === 'teacher' || s.screen === 'pick') {
              s.screen = 'overview'
              s.pick = undefined
            }
          }
        }
        s.openIds = ids
        s.revision = deck?.progress.revision
        if (s.screen === 'study' && deck?.progress.run?.phase === 'done') s.screen = 'overview'
        const teacher = s.screen === 'teacher' ? defaultTutor(ctx) : undefined
        if (s.teacher && !sameTutor(s.teacher, teacher)) {
          s.ticket = tag()
          s.comment = ''
          s.note = tag()
          publish(s)
        }
        s.teacher = teacher
        s.ops.clear()
        function command(op, index) {
          s.ops.set(JSON.stringify([op, index]), true)
          if (op === 'toggleItem') return { id: 'act', args: {
            op, ticket: s.rowsTicket, index, checked: !s.pick.selected.has(index),
          } }
          return { id: 'act', args: { op, ticket: s.ticket, ...(index === undefined ? {} : { index }) } }
        }
        return render({ s, caps, deck, shelf, teacher: s.teacher, command })
      } catch (error) {
        reset(s)
        s.ops.set(JSON.stringify(['home', undefined]), true)
        return { type: 'stack', children: [
          { type: 'callout', tone: 'warn', text: why(error, s.locale) },
          { type: 'actions', items: [{ label: t(s.locale, '返回题单', 'Library'), action: { id: 'act', args: { op: 'home', ticket: s.ticket } } }] },
        ] }
      }
    },
    data(scope, emit, caps) {
      const s = session(scope, caps?.locale)
      emit(stateFor(s))
      s.listeners.add(emit)
      return () => s.listeners.delete(emit)
    },
    actions: { act: perform(act), selected: perform(selected) },
  }
}
