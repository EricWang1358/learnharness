// The journal is DSH's. Rebuild the entire teaching view from committed, visible messages.
// A native user reading the same session sees ordinary Markdown, never an opaque tool payload.
export const confidenceStops = [0, 30, 50, 70, 90, 100]
export const lessonTitle = name => '学习课堂 · ' + name
export const titlePrefix = lessonTitle('')
export const isSlash = text => /(?:^|\s)\/[a-z0-9]+(?:-[a-z0-9]+)*(?=\s|$)/u.test(text)

export function courseFromText(text) {
  const found = /^\/learnharness (开课|续学|错题复测|整理课堂笔记)\r?\n课程名：(.+)\r?\n课程目录：(.+)\r?\n本次主题：(.+)$/u.exec(text.trim())
  if (!found) return
  try {
    const [course,directory,topic] = found.slice(2).map(v => JSON.parse(v))
    if ([course,directory,topic].every(v => typeof v === 'string') && course && directory.endsWith('/'+course)) {
      return {intent:found[1],course,directory,topic}
    }
  } catch { /* An ordinary message isn't a course binding. */ }
}

function visible(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(p => p.text).join('\n').trim()
}

// The first real user event owns the binding, even when it contained
// only a picture. Never fall through to a later /learnharness mention.
export function initialRequest(events) {
  const user=events.find(e=>e?.type==='user/message' && e.data?.source?.kind==='user')
  return user && {seq:user.seq,meta:courseFromText(visible(user.data.content))}
}

export function messages(entries) {
  const rows = [], seen = new Set(), streams = new Map()
  let turn, replyTo = null
  for (const { event: e } of entries) {
    if (!e?.data) continue
    const {data, seq, time} = e
    if (e.type === 'assistant/live-chunk') {
      const {attemptId,chunk} = data
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        streams.set(attemptId, (streams.get(attemptId) || '') + chunk.text)
      }
      continue
    }
    if (e.type === 'assistant/message' || e.type === 'assistant/attempt') streams.delete(data.attemptId)
    // The initiating user event can precede turn/start. A second turn or a
    // matching end closes its reply window even when no text was committed.
    if (e.type === 'turn/start') {
      if (turn != null && data.turn !== turn) replyTo = null
      turn = data.turn ?? seq
    }
    if (e.type === 'turn/end') {
      streams.clear()
      if (turn == null || data.turn == null || turn === data.turn) {
        turn = undefined
        replyTo = null
      }
    }
    if (seen.has(seq)) continue
    const who = e.type === 'user/message' && data.source?.kind === 'user' ? 'user'
      : e.type === 'assistant/message' ? 'teacher' : null
    if (!who) continue
    if (who === 'user') replyTo = seq
    else if (data.interrupted) replyTo = null
    const content = who === 'user' ? data.content : data.message?.content
    const text = visible(content)
    if (!text) continue
    seen.add(seq)
    const row = {id:seq, who, text, time, interrupted:!!data.interrupted}
    if (who === 'teacher') {
      row.replyTo = turn != null && data.turn != null && turn !== data.turn ? null : replyTo
      // A tool preamble is not the teacher's final response. Keep only that
      // distinction, never the tool's name, arguments or result.
      if (Array.isArray(content) && content.some(p=>p?.type==='tool-call')) row.continues = true
    }
    rows.push(row)
  }
  return {rows, streaming:[...streams.values()].at(-1) || ''}
}

// A reopened DSH session can retain an agent error from a previous operation.
// The last durable turn boundary wins. Never render raw provider errors, tool
// arguments, or the reason supplied by the model in an approval request.
export function classroomStatus(entries, native) {
  const approvals = new Set()
  let end, turn
  for (const {event} of entries) {
    const data = event?.data
    if (!data) continue
    switch (event.type) {
      case 'turn/start':
        approvals.clear()
        turn = data.turn
        end = undefined
        break
      case 'approval/asked':
        if (!end && data.id != null) approvals.add(data.id)
        break
      case 'approval/decided':
        approvals.delete(data.id)
        break
      case 'turn/end':
        if (turn != null && data.turn != null && data.turn !== turn) break
        approvals.clear()
        end = data.reason
        turn = undefined
        break
    }
  }
  if (native.running) return {approval: approvals.size > 0}
  if (native.awaitingFirstTurn || native.pendingSubmissions?.length || end?.kind === 'completed') return {}
  if (end && !['failed','error'].includes(end.kind)) return {}
  const error = end?.error?.message || end?.error || native.lastAgentError
  if (!error && !end) return {}
  const brief = String(error || '')
  if (/quota|insufficient[_ ](?:balance|credit)|额度不足|额度耗尽|余额不足/i.test(brief))
    return {failure:'当前模型额度不足。请切换下方的模型，再到 DSH 原会话查看未完成的消息。'}
  if (/rate[ _-]?limit|too many requests|限流|请求过于频繁/i.test(brief))
    return {failure:'模型请求过于频繁，请稍后再试，或切换下方的模型。'}
  if (/timed?\s*out|timeout|超时/i.test(brief))
    return {failure:'模型回复超时。请先在 DSH 查看这条消息的状态，避免重复提交。'}
  return {failure:'这轮对话未完成。请在 DSH 查看报错和排队消息，避免重复提交。'}
}

// Mask fenced examples without shifting UTF-16 offsets. Fenced code stays visible in
// explanations and in the question body, but cannot announce an answer or start a quiz.
export function teachingText(text) {
  let fence
  return text.replace(/^.*$/gm, line => {
    if (fence) {
      if (fence.test(line)) fence = undefined
    } else {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line)
      if (!open) return line
      fence = new RegExp('^[ \\t]{0,3}'+open[1][0]+'{'+open[1].length+',}[ \\t]*$','u')
    }
    return ' '.repeat(line.length)
  })
}
const quizHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)(?:\*\*)?[ \t]*(随堂题|摸底题|复测题|练习题|课堂提问|单选题|多选题|思考题|自由作答题|本次问题|诊断题|小测验|小测|提问|问题)(?=[·｜|：:（( \t*)】\-]|$)(?:[ \t]*[·｜|：:（( -]?[ \t]*(单选|多选|简答|自由作答|判断|问答)题?[）)]?)?[ \t]*(?:\*\*|】)?[ \t]*[：:]?[ \t]*/mu
const gradeHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)?(?:\*\*)?(?:批改|判定|判题|作答反馈|复测结果|反馈)[ \t]*[·\-|｜:： ]+[ \t]*(?:\*\*)?(需复习|需要复习|待复测|错误|部分正确|未通过|正确|通过|答对了|答错了)(?:\*\*|】)?(?:[ \t，,。！!：:]|$)/mu
const noteHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)(?:\*\*)?(?:课堂笔记|本课小结|课堂小结|学习笔记)/mu
const option = /^\s*(?:[-*]\s+)?(?:\*\*)?[(（]?([A-H])(?:[.．、:：)）]|\*\*[.．、:：)）])[ \t]*(?:\*\*)?[ \t]*(.+)$/u
const stop = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*)?(?:参考答案|答案|正确选项|解析|提示|解答)(?:[：:\s]|$)/mu

export function containsGrade(text) {
  return gradeHeader.test(text)
}

export function extractQuestion(text, manual = false, masked = teachingText(text)) {
  const header = quizHeader.exec(masked)
  if (!header && !manual) return
  const start = header ? header.index + header[0].length : 0
  const end = stop.exec(masked.slice(start))?.index ?? text.length
  const content = text.slice(start,start+end).trim()
  if (!content || content.length > 16000) return
  const lines = content.split(/\r?\n/u)
  const lead = lines.findIndex(s => option.test(s))
  const choices = []
  if (lead > 0) {
    for (const line of lines.slice(lead)) {
      const hit = option.exec(line)
      if (!line.trim()) continue
      if (!hit || hit[1] !== String.fromCharCode(65 + choices.length)) {
        // An incomplete or multiline choice should be shown verbatim with a text answer.
        if (!/^(?:请[选回]|你[会觉选]|[（(]?可多选|---)/u.test(line.trim())) choices.length = 0
        break
      }
      choices.push({letter:hit[1],text:hit[2].trim()})
    }
  }
  if (choices.length < 2) choices.length = 0
  const stem = (choices.length ? lines.slice(0,lead).join('\n') : content).trim()
  if (!stem) return
  const multiple = !!choices.length && /多选|选择所有|所有正确|不止一项/u.test((header?.[0] || '') + stem)
  return {stem,choices,multiple,kind:header?.[1] || '随堂题',intro:header ? text.slice(0,header.index).trim() : ''}
}

export function learnerText(text) {
  if (/^【跨端复测 #[a-f0-9]{64}】/u.test(text)) return '换一道题复测 · 同步错题'
  const action = /^【(作答|先问老师|复测|跳过|我还不会|转为题卡) #\d+】/u.exec(text)
  if (!action) return text.startsWith('【整理课堂笔记】') ? '整理并保存课堂笔记' : text
  switch (action[1]) {
    case '先问老师': return '追问 · '+text.slice(text.indexOf('\n')+1).trim()
    case '作答': return text.slice(action[0].length).trim() || '已交卷'
    case '复测': return /^【复测 #\d+】 先保留未答题 #\d+，/u.test(text) ? '暂存当前题，先换题复测' : '换一道题复测'
    case '跳过': return '跳过这道题'
    case '我还不会': return '我还不会，请讲解这道题'+(text.includes('\n思路：')?text.slice(text.indexOf('\n思路：')):'')
    default: return '把上条消息作为题目'
  }
}

export function resultLabel(q) {
  return q.passed ? '复测通过' : q.status
}

export function actionText(kind, question, {picks=[], thought='', confidence=50, pendingId} = {}) {
  const tag = '【' + kind + ' #' + question.id + '】'
  if (kind === '作答') {
    const answer = question.choices.filter(c => picks.includes(c.letter)).map(c => c.letter + '. ' + c.text)
    return [tag, answer.length && '选择：' + answer.join('；'), '把握度：' + confidence + '%', thought.trim() && '思路：' + thought.trim()].filter(Boolean).join('\n')
  }
  if (kind === '先问老师') return tag + ' 先别判分或换题，解惑后留在原题。\n' + thought.trim()
  if (kind === '复测') {
    const pause = Number.isSafeInteger(pendingId) ? '先保留未答题 #'+pendingId+'，不要批改或跳过它。复测批改后回到原题，不另出题。' : ''
    return tag + ' ' + pause + '请针对这道题的知识点换一个情境，出一道复测题，先不要透露答案。\n原题：' + question.stem
  }
  if (kind === '跳过') return tag + ' 跳过本题，不计对错。继续下一步。'
  if (kind === '我还不会') return tag + ' 请说明关键思路，记录为待复测。' + (thought.trim()?'\n思路：'+thought.trim():'')
  throw new Error('未知的课堂操作')
}

export function project(rows, onDetachedReview) {
  const questions = [], transcript = [], notes = [], map = new Map()
  let pending, grading, nativeAnswer, helped, parked, hintFor, ask = false
  let request, legacyShared
  for (const row of rows) {
    const copy = {...row}
    transcript.push(copy)
    if (row.who === 'user') {
      hintFor = undefined
      request = undefined
      const meta = courseFromText(row.text)
      if (meta) {
        copy.start = meta
        legacyShared = undefined
      }
      const shared = /^【跨端复测 #([a-f0-9]{64})】/u.exec(meta?.topic ?? row.text)
      if (shared && !pending && !grading && !parked) {
        request = {source:row.id, sharedRetry:shared[1]}
        if (onDetachedReview) legacyShared = shared[1]
        ask = false
        continue
      }
      if (meta) continue
      const cmd = /^【(作答|先问老师|复测|跳过|我还不会|转为题卡) #(\d+)】/u.exec(row.text)
      if (!cmd) {
        nativeAnswer = pending && !row.text.startsWith('【') ? row : undefined
        ask = !!pending
        continue
      }
      nativeAnswer = undefined
      const target = map.get(Number(cmd[2]))
      const kind = cmd[1]
      copy.action = kind
      if (kind === '转为题卡' && !pending) {
        const origin = transcript.find(m => m.who === 'teacher' && m.id === Number(cmd[2]))
        const q = origin && extractQuestion(origin.text,true)
        if (q && !target) add(origin,q)
        ask = true
      } else if (kind === '复测') {
        if (!target || target.status !== '待复测' || target.passed || parked || grading) continue
        const pause = /^【复测 #\d+】 先保留未答题 #(\d+)，/u.exec(row.text)
        const pauseId = pause ? Number(pause[1]) : undefined
        if (pauseId !== pending?.id || pending?.parent) continue
        request = {source:row.id, parent:target.parent ?? target.id, park:pending}
        ask = false
      } else if (target && target === pending) {
        if (kind === '先问老师') {
          copy.hintFor = hintFor = pending.id
          ask = true
          continue
        }
        ask = false
        target.answer = row.text
        target.answeredAt = row.time
        target.confidence = kind === '作答' ? row.text.match(/把握度：(\d+)%/u)?.[1] : undefined
        target.status = kind === '跳过' ? '已跳过' : kind === '我还不会' ? '待复测' : '待批改'
        grading = kind === '作答' ? target : undefined
        helped = kind === '我还不会' ? target : undefined
        pending = undefined
        if (!grading && parked) restore()
      }
      continue
    }
    if (hintFor != null) copy.hintFor = hintFor
    // Historical visible-only rows have no replyTo. Accept their immediate
    // reply, but never infer a retest from a later answer or a generic quiz.
    if (row.interrupted || (row.replyTo !== undefined && row.replyTo !== request?.source)) request = undefined
    if (row.interrupted) continue
    const response = request
    if (!row.continues) request = undefined
    const masked = teachingText(row.text)
    const result = gradeHeader.exec(masked)
    if (helped) {
      helped.feedback = row.text.slice(0,quizHeader.exec(masked)?.index ?? row.text.length).trim()
      helped = undefined
    }
    if (result && nativeAnswer && pending) {
      // Only an explicit verdict in the same DSH conversation completes a native reply.
      grading = pending
      grading.answer = nativeAnswer.text
      grading.answeredAt = nativeAnswer.time
      pending = nativeAnswer = undefined
      ask = false
    }
    if (result && grading && !ask) {
      const passed = ['正确','通过','答对了'].includes(result[1])
      grading.status = passed ? '正确' : '待复测'
      grading.gradedAt = row.time
      grading.feedback = row.text.slice(result.index).split(/\n(?=#{1,5} )/u,1)[0].trim()
      if (passed && grading.parent) {
        for (const q of questions) {
          if ((q.id === grading.parent || q.parent === grading.parent) && q.status === '待复测') q.passed = true
        }
      }
      grading = undefined
      if (parked) restore()
    }
    if (noteHeader.test(masked)) {
      notes.push(row)
      continue
    }
    const quiz = extractQuestion(row.text,false,masked)
    const retest = quiz?.kind === '复测题' ? response : undefined
    if (quiz) request = undefined
    if (retest?.park && pending === retest.park && !ask && !parked) {
      parked = pending
      parked.status = '稍后作答'
      pending = undefined
    }
    if (!quiz && !result && !pending && !grading && /[?？]|下列|请[回选写判简解计算说明]|^A[.、．]/mu.test(masked)) copy.canPractice = true
    if (quiz && !pending && !ask) add(copy,quiz,retest)
  }
  function add(row,q,retest) {
    pending = {...q,id:row.id,time:row.time,status:'待回答',parent:retest?.parent}
    if (retest?.sharedRetry) pending.sharedRetry = retest.sharedRetry
    // Older clients consumed the token on the next card regardless of turns.
    // Report that possible historical link for audit only, never for scoring.
    if (legacyShared && !retest && q.kind === '复测题') onDetachedReview?.({sharedRetry:legacyShared,id:row.id})
    legacyShared = undefined
    row.question = pending
    questions.push(pending)
    map.set(row.id,pending)
    grading = undefined
    ask = false
  }
  function restore() {
    pending = parked
    pending.status = '待回答'
    parked = undefined
    ask = false
  }
  const missed = questions.filter(q => q.status === '待复测' && !q.passed && !(q.parent && map.has(q.parent)))
  return {questions, transcript, pending, parked, missed, notes, grading}
}

export function notebook(course, state) {
  const lines = ['# '+course,'']
  for (const note of state.notes) lines.push(note.text,'')
  if (state.questions.length) lines.push('## 答题记录','')
  state.questions.forEach((q,i) => {
    lines.push('### '+(i+1)+'. '+q.stem,'',...q.choices.map(c => c.letter+'. '+c.text),'',q.answer ? learnerText(q.answer) : '尚未作答','',
      '状态：'+resultLabel(q)+(q.passed?'（原作答需复习）':''),'',q.feedback||'','')
  })
  return lines.join('\n').trim()+'\n'
}
