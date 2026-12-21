import { LIMITS, letter, optionText, readingPages } from './pack.js'
import { counts, current, reference } from './practice.js'
import { routeName } from './tutor.js'
import { GROUP_SIZE, locate, QUERY_LENGTH } from './locate.js'
import { questionParts } from './heading.js'
import { FILTER_LIMIT, PICK_PAGE } from './selection.js'

const compact = (str, n = 74) => str.length > n ? str.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : str
const text = (value, style) => ({ type: 'text', text: value, ...(style ? { style } : {}) })
const small = value => ({ ...text(value, { size: 'caption' }), tone: 'muted' })
const title = value => text(value, { size: 'subtitle', weight: 'semibold' })
const section = value => text(value, { weight: 'semibold' })
const note = (value, tone = 'info') => ({ type: 'callout', text: value, tone })
const stack = (children, card = 'plain') => ({
  type: 'stack', style: { card, gap: 'S', ...(card === 'plain' ? {} : { padding: 'M' }) },
  children: children.flat().filter(Boolean),
})
const body = (...children) => ({ ...stack(children), v: 2, accent: 'app', style: { gap: 'M' } })
const actions = (...buttons) => ({ type: 'actions', items: buttons.filter(Boolean) })
const list = items => ({ type: 'list', items })
const meter = (value, max, label, caption) => ({ type: 'progress', value, max, label, caption })
const has = (caps, type) => caps.components?.includes(type)
export const canType = caps => has(caps, 'form') && has(caps, 'textField') && has(caps, 'chips')

// Native text nodes are capped at 2000 UTF-16 units. Keep the original
// statement, including code and blank lines. Never shorten it to a title.
function paragraphs(str) {
  if (!str) return []
  const nodes = []
  for (let offset = 0; offset < str.length;) {
    let end = Math.min(str.length, offset + 1860)
    if (end < str.length) {
      const newline = str.lastIndexOf('\n', end - 1)
      if (newline - offset > 960) end = newline + 1
      if (/[\uD800-\uDBFF]/.test(str[end - 1])) end--
    }
    nodes.push(text(str.slice(offset, end)))
    offset = end
  }
  return nodes
}

const choices = q => q.choices?.length ? stack(q.choices.map((s, i) => text(optionText(s, i))), 'surface') : null
const kind = (q, t) => ({
  single: t('单选', 'Single choice'), multiple: t('多选', 'Multiple choice'),
  bank: t('选词填空', 'Word bank'), write: t('自由作答', 'Written response'),
})[q.kind]

const outcome = (r, t) => ({
  passed: t('独立通过', 'Passed'), helped: t('借助提示完成', 'Solved with help'),
  review: t('需要再练', 'Try again'), unrated: t('待核对', 'Check your work'), skipped: t('已跳过', 'Skipped'),
})[r.outcome]

function summary(deck, t) {
  const { progress: p, pack } = deck
  const { passed, redo, remaining } = counts(p)
  const parts = []
  if (pack.questions.length) parts.push(t('独立通过 ', 'Passed ') + passed + ' / ' + p.results.length)
  if (redo) parts.push(t('待复测 ', 'Review ') + redo)
  if (remaining) parts.push(t('未做 ', 'New ') + remaining)
  if (pack.materials.length) parts.push(t('资料 ', 'Readings ') + pack.materials.length)
  return parts.join('   ·   ')
}

export function pageOf(deck, index) {
  const item = deck.pack.materials[index]
  const pages = readingPages(item.text)
  const page = Math.min(deck.progress.pages[index], pages.length - 1)
  return { heading: item.title, page, count: pages.length, excerpt: pages[page] }
}

export function render({ s, caps, deck, shelf, teacher, command }) {
  const t = (zh, en) => caps.locale?.startsWith('en') ? en : zh
  // V2 reserves primary styling for the app. Use familiar native icons.
  const button = (label, op, style, index) => ({
    label, action: command(op, index),
    ...(style === 'primary' ? { icon: op === 'explain' ? 'sparkle' : op === 'show' ? 'list' : 'play' } :
      style === 'plain' ? { style } : op === 'pickFile' ? { icon: 'folder' } : {}),
  })
  const link = (label, op, index) => button(label, op, 'plain', index)
  const primary = (label, op, index) => button(label, op, 'primary', index)
  const home = () => link(t('题单', 'Library'), 'home')
  const back = () => link(t('返回题单概览', 'Pack overview'), 'back')
  const demo = id => id === 'demo' ? t('内置示例', 'Sample') : t('已导入', 'Imported')
  const files = caps.features?.includes('files')

  if (s.screen === 'home') {
    const { decks, unreadable } = shelf
    const current = decks[0]
    return body(
      current && stack([
        small(current.progress.updated ? t('上次学习', 'Recently opened') : demo(current.id)),
        title(current.pack.title),
        text(summary(current, t)),
        actions(primary(current.progress.updated ? t('继续学习', 'Resume') : t('打开题单', 'Open pack'), 'open', 0)),
      ], 'tinted'),
      decks.length > 1 && stack([
        section(t('其他题单', 'More packs')),
        list(decks.slice(1).map((d, i) => ({
          title: compact(d.pack.title), subtitle: summary(d, t),
          trailing: demo(d.id), action: command('open', i + 1),
        }))),
      ]),
      unreadable > 0 && note(t('有题单无法读取，原文件已保留。', 'Some packs could not be read. Files kept.'), 'warn'),
      stack([
        section(t('从电脑带到手机 · Beta', 'Bring a pack from your computer · Beta')),
        small(t('此功能可选。练习进度不会自动同步到电脑。', 'Optional feature. Progress does not sync automatically to your computer.')),
        small(files
          ? t('支持 LearnH 题单（.json）、Markdown 和 TXT，每份最多 1 MiB。所选文件会发到当前 DSH 主机。仅在手机上使用时，请先确认连接的是本机。', 'LearnH JSON packs, Markdown or TXT, up to 1 MiB each. Files go to the connected DSH host. For phone-only use, select the local host first.')
          : t('当前连接不支持选文件。请在新版 DSH-go 本机引擎中打开。', 'Use a recent DSH-go local engine to enable file selection.')),
        actions(files && button(t('导入题单或资料', 'Import a file'), 'pickFile'), link(t('使用说明', 'How it works'), 'help')),
      ], 'outlined'),
    )
  }

  if (s.screen === 'help') return body(
    title(t('手机上怎么练', 'Study on your phone')),
    section(t('1　准备题目', '1　Prepare')),
    text(t('在电脑端的「错题复测」选题，点「带到手机」。也能用随包的制题页整理自己的题目。', 'Select questions in Retest on your computer and export to your phone. You can also use the offline editor.')),
    section(t('2　用文件传递', '2　Transfer')),
    text(t('把 JSON 题单发到自己的手机，在本页选择文件。重复导入同一内容会保留进度。纯文字资料可直接导入 .md 或 .txt。', 'Transfer the JSON file to your phone. Importing the same pack again keeps your progress. You can also open .md and .txt readings.')),
    section(t('3　随时接着做', '3　Resume')),
    text(t('提交后当前主机会保存本题的最近一次答案。只有标准选项能自动判分，主观题可以自评或请 AI 讲解。错题、借助提示、跳过和待核对的题可单独复测。', 'The latest submitted answer is saved on this host. Explicit keys are graded locally. Check other answers yourself or ask AI. Revisit missed, assisted, skipped and unchecked questions.')),
    note(t('文件保存在当前 DSH 主机，不回写电脑课程。按确认键才调用模型。发往对话框的草稿由你检查后发送。', 'Saved on this DSH host. Desktop courses are unchanged. AI requires confirmation. Review chat drafts before sending.')),
    actions(primary(t('返回题单', 'Back to library'), 'home')),
  )

  const { id, pack, progress: p } = deck
  const run = p.run
  const totals = counts(p)
  if (s.screen === 'overview') {
    const started = p.results.some(Boolean)
    const done = run?.phase === 'done'
    const n = pack.questions.length
    return body(
      stack([small(done ? t('本轮完成', 'Round complete') : demo(id)), title(pack.title),
        n > 0 && meter(totals.passed, n, t('独立通过', 'Passed'), totals.passed + ' / ' + n),
        n > 0 && small(summary(deck, t))]),
      n > 0 && stack([
        actions(!done && primary(!started && !run.review ? t('开始练习', 'Start') : run.phase === 'feedback'
          ? t('继续核对', 'Check answer') : t('继续练习', 'Resume'), 'study'),
        totals.redo > 0 && !(!done && run.review) && button(t('复测 ', 'Retry ') + totals.redo + t(' 题', ''), 'review', done ? 'primary' : undefined),
        done && totals.remaining > 0 && button(t('做未答题', 'New questions'), 'remaining'),
        done && button(t('从头再练', 'Practice again'), 'restart', !totals.redo ? 'primary' : undefined)),
        (started || n > 1) && actions(n > 1 && link(t('挑题练习', 'Choose questions'), 'choose'),
          started && link(t('查看练习记录', 'See results'), 'results')),
      ]),
      pack.materials.length > 0 && stack([section(t('阅读资料', 'Readings')), list(pack.materials.map((m, i) => ({
        title: compact(m.title),
        subtitle: p.pages[i] ? t('续读第 ', 'Resume on page ') + (p.pages[i] + 1) + t(' 页', '') : t('开始阅读', 'Read'),
        icon: 'book', action: command('read', i),
      })))]),
      !canType(caps) && note(t('升级 DSH-go 可使用输入框。此版本可在心里作答，再对照解析。', 'Update DSH-go for typed answers. You can recall and compare here.')),
      actions(home(), link(id === 'demo' ? t('重置示例', 'Reset sample') : t('移除题单', 'Remove pack'), 'remove')),
    )
  }

  if (s.screen === 'pick') {
    const { query, scope, matches, offset, selected } = s.pick
    const stop = Math.min(offset + PICK_PAGE, matches.length)
    const scopes = { all: t('全部', 'All'), remaining: t('未作答', 'New'), review: t('待复测', 'Review') }
    const scopeButton = id => button(id === scope ? '✓ ' + scopes[id] : scopes[id], 'pickScope',
      id === scope ? undefined : 'plain', id)
    return body(
      title(t('挑题练习', 'Choose questions')),
      actions(scopeButton('all'), scopeButton('remaining')),
      actions(scopeButton('review'), query && link(t('清除搜索', 'Clear search'), 'resetQuery')),
      has(caps, 'form') && has(caps, 'textField') && {
        type: 'form', submitLabel: t('筛选题目', 'Filter'), submit: command('pickSearch'),
        children: [{
          type: 'textField', bind: 'data.form.f' + s.form, required: true, maxLength: FILTER_LIMIT,
          label: t('输入题干关键词，或用 # 指定题单序号', 'Words in the question, or # and pack numbers'),
          placeholder: t('例如 任务 重试 或 #1,3-5', 'e.g. task retry or #1,3-5'),
        }],
      },
      query && small(t('当前筛选 · ', 'Filter · ') + query),
      section(t('已选 ', 'Selected ') + selected.size + ' / ' + matches.length +
        (matches.length > PICK_PAGE ? '  ·  ' + (offset + 1) + '–' + stop : '')),
      actions(back(), selected.size > 0 && primary(t('练这 ', 'Practice ') + selected.size + t(' 题', ''), 'beginPick')),
      !matches.length && small(t('没有匹配的题目。试试其他关键词或切换到全部。', 'No matches. Try other words or switch to All.')),
      matches.length > 0 && small(t('点题目可选中或取消。更改筛选会选中全部匹配题。', 'Tap to select or deselect. A new filter selects all matches.')),
      matches.length > 0 && list(matches.slice(offset, stop).map(i => ({
        title: compact((i + 1) + '. ' + questionParts(pack.questions[i].prompt).stem.replace(/\s+/g, ' ')),
        subtitle: p.results[i] ? outcome(p.results[i], t) : scopes.remaining,
        trailing: selected.has(i) ? t('✓ 已选', '✓ In') : t('＋ 选入', '+ Add'), action: command('toggleItem', i),
      }))),
      matches.length > PICK_PAGE && actions(offset > 0 && link(t('上一页', 'Previous'), 'pickPrev'),
        stop < matches.length && link(t('下一页', 'Next'), 'pickNext')),
      matches.length > 0 && actions(selected.size !== matches.length && link(t('全选匹配题', 'Select all matches'), 'pickAll'),
        selected.size > 0 && link(t('清空选择', 'Deselect all'), 'pickNone')),
      matches.length > 0 && small(t('按题单顺序练习。每次只更新当前题目的记录。',
        'Practice in pack order. Only the current result is updated.')),
    )
  }

  if (s.screen === 'remove') return body(
    title(pack.title),
    note(id === 'demo' ? t('将清空示例题的作答记录和阅读进度。', 'Clear the sample answers and reading position?') :
      t('将删除此主机中的这份题单、作答记录和阅读进度。电脑上的文件和课程会保留。', 'Remove this pack and its progress from this host? Your original files and courses will stay intact.'), 'warn'),
    actions(primary(t('取消', 'Cancel'), 'back'), button(id === 'demo' ? t('确认重置', 'Reset sample') : t('确认移除', 'Remove pack'), 'confirmRemove')),
  )

  if (s.screen === 'locate') {
    const reading = pack.materials[s.reading]
    const { length, rows, mode } = locate(reading.text, s.lookup)
    const start = Math.min(s.offset, Math.max(0, Math.floor((rows.length - 1) / GROUP_SIZE) * GROUP_SIZE))
    const end = Math.min(rows.length, start + GROUP_SIZE)
    const label = mode === 'outline' ? t('目录', 'Contents') : mode === 'pages' ? t('分页', 'Pages') : '“' + s.lookup + '”'
    return body(
      title(reading.title),
      small(t('当前第 ', 'Reading page ') + (p.pages[s.reading] + 1) + ' / ' + length),
      has(caps, 'form') && has(caps, 'textField') && {
        type: 'form', submitLabel: t('查找或跳页', 'Find or jump'), submit: command('lookup'),
        children: [{
          type: 'textField', bind: 'data.form.f' + s.form, required: true, maxLength: QUERY_LENGTH,
          label: t('用空格组合关键词，输入 #3 直达第 3 页', 'Combine keywords with spaces or use #3 for page 3'),
          placeholder: t('在这份资料中查找', 'Search this reading'),
        }],
      },
      section(label + (end ? '   ·   ' + (start + 1) + '–' + end + ' / ' + rows.length : '')),
      end ? list(rows.slice(start, end).map(({ page, snippet }) => ({
        title: compact(snippet || t('空白页', 'Blank page')),
        trailing: t('第 ', 'p. ') + (page + 1) + t(' 页', ''), action: command('jumpPage', page),
      }))) : small(t('没有找到匹配的页面，试试更短的关键词。', 'No pages found. Try fewer keywords.')),
      rows.length > GROUP_SIZE && actions(start > 0 && link(t('上一组', 'Previous'), 'lookupPrev'),
        end < rows.length && link(t('下一组', 'Next'), 'lookupNext')),
      actions(link(t('返回阅读', 'Back to reading'), 'returnReading'), s.lookup && link(t('清除搜索', 'Clear search'), 'clearLookup')),
    )
  }

  if (s.screen === 'reading') {
    const { heading, page, count, excerpt } = pageOf(deck, s.reading)
    return body(
      title(heading),
      meter(page + 1, count, t('阅读进度', 'Reading'), (page + 1) + ' / ' + count),
      count > 1 && actions(link(has(caps, 'form') && has(caps, 'textField') ?
        t('目录与查找', 'Contents and search') : t('目录', 'Contents'), 'locate')),
      text(excerpt),
      count > 1 && actions(page > 0 && button(t('上一页', 'Previous'), 'previousPage'),
        page + 1 < count && primary(t('下一页', 'Next page'), 'nextPage'), page + 1 === count && primary(t('读完了', 'Finish'), 'back')),
      actions(button(t('用本页出题', 'Quiz me'), 'teach'), link(t('复制本页', 'Copy page'), 'copyPage')),
      small(t('「用本页出题」会把本页和要求填进对话框，由你确认发送。', 'Quiz me drafts a request using this page only. You decide whether to send.')),
      actions(back()),
    )
  }

  if (s.screen === 'results') {
    const completed = p.results.flatMap((r, i) => r ? [i] : [])
    const start = Math.min(s.start, Math.max(0, Math.floor((completed.length - 1) / 8) * 8))
    return body(
      title(t('练习记录', 'Results')),
      small(t('每题展示最近一次作答。', 'Latest attempt per question.')),
      completed.length > 0 && list(completed.slice(start, start + 8).map(i => ({
        title: compact((i + 1) + '. ' + questionParts(pack.questions[i].prompt).stem.replace(/\s+/g, ' ')),
        subtitle: outcome(p.results[i], t), action: command('inspect', i),
      }))),
      completed.length > 8 && actions(start > 0 && link(t('上一页', 'Previous'), 'listPrev'),
        start + 8 < completed.length && link(t('下一页', 'Next'), 'listNext')),
      actions(back(), button(t('复制复习清单', 'Copy review list'), 'copyResults')),
      small(t('清单不含作答原文。在电脑的「错题复测 → 从手机选题」或离线制题页，打开原题单并粘贴整份清单。', 'No answers are copied. Open the original pack in desktop Retest or the offline editor, then paste the complete list.')),
    )
  }

  const inspecting = s.screen === 'inspect'
  const i = inspecting ? s.index : current(p)
  const q = pack.questions[i]
  const r = p.results[i]
  const isFeedback = inspecting || run.phase === 'feedback'
  const first = q.recallFirst && !run.shown && !isFeedback
  const { heading, stem } = questionParts(q.prompt)
  const questions = stack([paragraphs(q.context), heading && small(heading), paragraphs(stem), !first && choices(q), !first && q.after && text(q.after)])
  const number = t('第 ', 'Question ') + (i + 1) + t(' 题', '') + ' · ' + kind(q, t)
  const completed = run.position + (isFeedback ? 1 : 0)
  const header = stack([small(compact(pack.title)), inspecting ? section(number) :
    meter(completed, run.list.length, (run.review ? t('复测 · ', 'Retry · ') : '') + number,
      t('已完成 ', 'Done ') + completed + ' / ' + run.list.length)])
  if (!isFeedback) {
    const bind = suffix => 'data.form.' + suffix + s.form
    const cards = [
      header, questions,
      run.hinted && q.hint && note(q.hint),
      first && small(t('先在心里答一遍，再展开选项。', 'Try recalling an answer before revealing the options.')),
      first ? actions(primary(t('查看选项', 'Show options'), 'show')) :
        canType(caps) ? {
          type: 'form', submitLabel: t('提交作答', 'Check answer'), submit: command('submit'),
          children: [
            q.choices && {
              type: 'chips', bind: bind('c'), required: true, label: q.kind === 'multiple' ?
                t('选择所有符合的项', 'Select all that apply') : t('选择一项', 'Select one'),
              multi: q.kind === 'multiple',
              options: q.choices.map((_, i) => ({ label: letter(i), value: letter(i) })),
            },
            {
              type: 'textField', bind: bind('t'), label: q.choices ? t('理由（可选）', 'Reason (optional)') : t('你的回答', 'Your answer'),
              required: !q.choices, multiline: true, maxLines: q.choices ? 2 : 5, maxLength: LIMITS.response,
              placeholder: t('写下你的思路…', 'Write your reasoning…'),
            },
          ].filter(Boolean),
        } : actions(primary(t('我已想好，查看解析', 'Compare answer'), 'recall')),
      actions(!run.hinted && q.hint && link(t('看提示', 'Hint'), 'hint'),
        link(t('跳过', 'Skip'), 'skip'), back()),
    ]
    return body(...cards)
  }

  const ref = reference(q)
  const selected = [...r.selected.map(letter), r.text].filter(Boolean).join('　')
  const grade = r.judge === 'key' ? t('标准答案核对', 'Answer key') : r.judge === 'self' ? t('自评', 'Self-check') : ''
  const marked = stack([
    note([outcome(r, t), grade].filter(Boolean).join(' · '), r.outcome === 'passed' ? 'good' : r.outcome === 'unrated' ? 'info' : 'warn'),
    selected && section(t('你的回答', 'Your answer')),
    selected && text(selected),
    ref && section(t('参考答案', 'Reference')),
    paragraphs(ref),
    !ref && small(t('本题没有附参考答案，可请 AI 核对。', 'No reference was supplied. You can ask AI to check.')),
  ], 'outlined')
  if (s.screen === 'teacher') {
    return body(
      title(t('请 AI 核对并讲解', 'Ask AI to check')),
      teacher ? stack([
        section(compact(routeName(teacher), 160)),
        small(t('确认后将本题、你的本次回答和参考答案发给上面的模型，可能产生费用。不会发送其他题目或课程。', 'Only this question, answer and reference go to the model above. Provider charges may apply.')),
        !s.comment && actions(primary(t('确认并讲解', 'Confirm and explain'), 'explain')),
        text({ $: 'data.note.' + s.note }),
        small(t('AI 建议仅供参考。你可以回到本题自评。', 'AI feedback is advisory. Return to check your work.')),
      ], 'outlined') : note(t('当前主机未配置可用的默认模型。', 'No default model is available.')),
      actions(button(t('回到本题', 'Back to result'), 'study'), link(t('写入对话框', 'Draft in chat'), 'discuss')),
    )
  }
  const controls = !inspecting && (!q.key || !r.selected.length) && r.judge !== 'skip' && actions(
    button(t('我答对了', 'Got it'), 'passed'), button(t('还需再练', 'Retry later'), 'missed'))
  return body(header, questions, marked,
    controls,
    !inspecting && r.judge !== 'skip' && actions(link(t('AI 核对与讲解', 'Ask AI'), 'teacher'), link(t('继续追问', 'Draft follow-up'), 'discuss')),
    !inspecting && r.judge !== 'skip' && small(t('「继续追问」只填写对话草稿。', 'Follow-up only drafts a message.')),
    inspecting ? actions(primary(t('返回记录', 'Back to results'), 'results')) :
      actions(primary(run.position === run.list.length - 1 ? t('本轮小结', 'Finish round') : t('下一题', 'Next question'), 'next'), back()),
    actions(link(t('复制本题', 'Copy question'), 'copyQuestion')),
  )
}
