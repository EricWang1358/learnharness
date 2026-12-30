import {gradeFeedback,gradeResponse,legacySupplement,noteRequest} from './grading.js'
import {extendsRows} from './message-rows.js'
import {helpEvidence} from './help-evidence.js'
export {containsGrade} from './grading.js'

// The journal is DSH's. Rebuild the entire teaching view from committed, visible messages.
// A native user reading the same session sees ordinary Markdown, never an opaque tool payload.
export const confidenceStops = [0, 30, 50, 70, 90, 100]
// v1 writes confidence directly after the tag or the single choice line.
// The same words inside an option or the learner's prose are not metadata.
const answerConfidence=/^【作答 #\d+】[ \t]*(?:\r?\n)?(?:选择[：:][^\r\n]*\r?\n)?把握度[：:][ \t]*(100|\d{1,2})%[ \t]*(?=\r?\n|$)/u
export const lessonTitle = name => '学习课堂 · ' + name
export const titlePrefix = lessonTitle('')
const slashToken=/(^|\s)(\/[a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/u
export const isSlash = text => slashToken.test(text)
// Text copied out of a teacher's question is a literal, never a command
// the learner chose to run. Leave typed answers and chat validation alone.
const slashTokens=new RegExp(slashToken.source,'gu')
export function quoteQuestionText(text){
  if(!isSlash(text))return text
  // Adding inline backticks inside a code span or a fenced program would
  // change that code. Use a single reversible string literal instead.
  if(text.includes('`')||text.includes('~~~'))return JSON.stringify(text).replaceAll('/','\\/')
  return text.replace(slashTokens,'$1`$2`')
}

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

function textParts(content) {
  // Native text-only turns need no intermediate arrays. Mixed parts still
  // use the original text ordering, newline and tool-boundary rules.
  if (content.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string') return content[0].text
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(p => p.text).join('\n')
}

function visible(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return textParts(content).trim()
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
    // Keep the existing normalized journal bytes. Preserve indentation
    // separately so trimming a text block cannot promote a code example.
    const parts=Array.isArray(content) ? textParts(content) : undefined
    const text = parts===undefined ? visible(content) : parts.trim()
    if (!text) continue
    seen.add(seq)
    const row = {id:seq, who, text, time, interrupted:!!data.interrupted}
    if (who === 'teacher') {
      row.replyTo = turn != null && data.turn != null && turn !== data.turn ? null : replyTo
      // A tool preamble is not the teacher's final response. Keep only that
      // distinction, never the tool's name, arguments or result.
      if (Array.isArray(content)) {
        const tool=content.length===1?-1:content.findLastIndex(p=>p?.type==='tool-call')
        const final=tool<0?parts:textParts(content.slice(tool+1))
        if(/^(?:[ \t]*\r?\n)*(?: {4}|\t)/u.test(final))row.indented=true
        if(tool>=0){
          // Older hosts also commit final text after a tool block in the
          // same message. Never use the tool preamble as a final verdict.
          const tail=final.trim()
          if(tail)row.gradeStart=text.length-tail.length
          else row.continues=true
        }
      }
    }
    rows.push(row)
  }
  return {rows, streaming:[...streams.values()].at(-1) || ''}
}

// DSH 0.4.1 aggregates queued, admitting and steering messages in the inbox.
// During a handover, either snapshot shape can still report an unsettled send.
export function hasPendingSubmission(native) {
  const inbox = native.inbox
  return Boolean(native.pendingSubmissions?.length || inbox?.hasUnsettled ||
    inbox?.queue?.length || inbox?.admitting?.length || inbox?.steering?.length)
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
  if (native.awaitingFirstTurn || hasPendingSubmission(native) || end?.kind === 'completed') return {}
  if (end && !['failed','error'].includes(end.kind)) return {}
  const error = end?.error?.message || end?.error || native.lastAgentError
  if (!error && !end) return {}
  const brief = String(error || '')
  if (/quota|insufficient[_ ](?:balance|credit)|额度不足|额度耗尽|余额不足/i.test(brief))
    return {failure:'当前模型额度不足。请在 DSH 原会话核对未完成的消息。',offerModel:true}
  if (/rate[ _-]?limit|too many requests|限流|请求过于频繁/i.test(brief))
    return {failure:'模型请求过于频繁，请稍后再试。',offerModel:true}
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
const quizHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)(?:\*\*)?[ \t]*(随堂题|摸底题|复测题|练习题|课堂提问|单选题?|多选题?|简答题?|自由作答题?|思考题|本次问题|诊断题|小测验|小测|提问|问题)(?=[·｜|：:（( \t*)】\-]|$)(?:[ \t]*[·｜|：:（( -]?[ \t]*(单选|多选|简答|自由作答|判断|问答)题?(?=[ \t*）)】：:]|$)[）)]?)?[ \t]*(?:\*\*|】)?[ \t]*[：:]?[ \t]*/mu
const option = /^\s*(?:[-*]\s+)?(?:\*\*)?[(（]?([A-H])(?:[.．、:：)）]|\*\*[.．、:：)）])[ \t]*(?:\*\*)?[ \t]*(.+)$/u
const stop = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*)?(?:参考答案|答案|正确选项|解析|提示|解答)(?:[：:\s]|$)/mu

export function extractQuestion(text, manual = false, masked = teachingText(text)) {
  const header = quizHeader.exec(masked)
  if (!header && !manual) return
  const start = header ? header.index + header[0].length : 0
  const end = stop.exec(masked.slice(start))?.index ?? text.length
  const content = text.slice(start,start+end).trim()
  if (!content || content.length > 16000) return
  const lines = content.split(/\r?\n/u)
  const kind = header?.[1] || '随堂题'
  const mode = /^(单选|多选|简答|自由作答)题?$/u.exec(kind)?.[1] || header?.[2]
  // In an open question, lettered lines are part of the text to discuss.
  const open = mode === '简答' || mode === '自由作答' || mode === '问答'
  const lead = open ? -1 : lines.findIndex(s => option.test(s))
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
  const multiple = !!choices.length && (mode ? mode === '多选' : /多选|选择所有|所有正确|不止一项/u.test(stem))
  return {stem,choices,multiple,kind,intro:header ? text.slice(0,header.index).trim() : ''}
}

export function learnerText(text) {
  if (/^【跨端复测 #[a-f0-9]{64}】/u.test(text)) return '换一道题复测 · 同步错题'
  const action = /^【(作答|先问老师|复测|跳过|我还不会|转为题卡|补充批改) #(\d+)】/u.exec(text)
  if (!action) return text.startsWith('【整理课堂笔记】') ? '整理并保存课堂笔记' : text
  switch (action[1]) {
    case '补充批改': return '补充批改 · #'+action[2]
    case '先问老师': return '追问 · '+text.slice(text.indexOf('\n')+1).trim()
    case '作答': return text.slice(action[0].length).trim() || '已交卷'
    case '复测': return /^【复测 #\d+】 先保留未答题 #\d+，/u.test(text) ? '暂存当前题，先换题复测' : '换一道题复测'
    case '跳过': return '跳过这道题'
    case '我还不会': return '我还不会，请讲解这道题'+(text.includes('\n思路：')?text.slice(text.indexOf('\n思路：')):'')
    default: return '把上条消息作为题目'
  }
}

export function resultLabel(q) {
  if(q.passed)return '复测通过'
  if(q.assisted)return q.help?.kind==='reference'?'参考后答对 · 待复测':'提示后答对 · 待复测'
  return q.help?.kind==='uncertain'&&q.status==='正确'?'原判正确 · 帮助情况待核对':q.status
}

export function actionText(kind, question, {picks=[], thought='', confidence=50, pendingId} = {}) {
  const tag = '【' + kind + ' #' + question.id + '】'
  if (kind === '作答') {
    if (!Array.isArray(picks) || picks.some(letter => !question.choices.some(c => c.letter === letter)))
      throw Error('草稿里有不属于本题的选项，请重新作答。')
    if (question.choices.length && (!picks.length || (!question.multiple && picks.length !== 1)))
      throw Error(question.multiple ? '请至少选择一项。' : '单选题只能选择一项。')
    if (!question.choices.length && !thought.trim()) throw Error('请先填写回答。')
    const answer = question.choices.filter(c => picks.includes(c.letter)).map(c => c.letter + '. ' + quoteQuestionText(c.text))
    return [tag, answer.length && '选择：' + answer.join('；'), '把握度：' + confidence + '%', thought.trim() && '思路：' + thought.trim()].filter(Boolean).join('\n')
  }
  if (kind === '补充批改') return tag + ' 请只核对本会话中【作答 #'+question.id+'】及对应原题。首行单独写「### 批改 · 正确」或「### 批改 · 需复习」，再说明依据。找不到原题或原作答时请说明，不要猜测。保留当前题，不另出题。'
  if (kind === '先问老师') return tag + ' 先别判分或换题，解惑后留在原题。\n' + thought.trim()
  if (kind === '复测') {
    const pause = Number.isSafeInteger(pendingId) ? '先保留未答题 #'+pendingId+'，不要批改或跳过它。复测批改后回到原题，不另出题。' : ''
    return tag + ' ' + pause + '请针对这道题的知识点换一个情境，出一道复测题，先不要透露答案。\n原题：' + quoteQuestionText(question.stem)
  }
  if (kind === '跳过') return tag + ' 跳过本题，不计对错。继续下一步。'
  if (kind === '我还不会') return tag + ' 请说明关键思路，记录为待复测。' + (thought.trim()?'\n思路：'+thought.trim():'')
  throw new Error('未知的课堂操作')
}

// A later grade or retest can update an old card. A manual conversion can
// even attach a question to an old teacher row. Fork those mutable objects
// and reconnect every outstanding operation before consuming the suffix.
function resumeLesson(prior) {
  const map=new Map()
  if(!prior)return {questions:[],transcript:[],notes:[],map}
  const copies=new Map()
  const questions=prior.questions.map(q=>{
    const copy={...q}
    copies.set(q,copy)
    map.set(q.id,copy)
    return copy
  })
  const card=q=>copies.get(q)
  const transcript=prior.transcript.map(row=>row.question?{...row,question:card(row.question)}:{...row})
  return {
    questions,transcript,notes:prior.notes.slice(),map,
    pending:card(prior.pending),awaiting:card(prior.awaiting),parked:card(prior.parked),helped:card(prior.helped),
    gradeRequest:prior.gradeRequest && {...prior.gradeRequest,target:card(prior.gradeRequest.target)},
    request:prior.request && {...prior.request,park:card(prior.request.park)},
    hintFor:prior.hintFor,helpRequest:prior.helpRequest,ask:prior.ask,takingNotes:prior.takingNotes,legacyShared:prior.legacyShared,
  }
}

// Optional caller-owned checkpoint for one journal. Only a verified strict
// append can resume. Audit callbacks then cover the suffix alone. Commit
// the new checkpoint after replay succeeds, so errors leave the old one valid.
export function project(rows, onDetachedReview, onIgnoredGrade, checkpoint, onFeedback) {
  const prior=extendsRows(checkpoint?.current?.rows,rows)?checkpoint.current:undefined
  const offset=prior?.rows.length??0
  const added=checkpoint?rows.slice(offset).map(row=>({...row})):rows
  const saved=resumeLesson(prior)
  const {questions,transcript,notes,map}=saved
  // A supplement can resolve an older card after a newer one, even at
  // the same timestamp. Keep the outcome's owner only in replay state.
  let lastOutcomeId=prior?.lastOutcomeId??null
  // Keep the open failures for each original together. On resume these
  // must point at the copies, never at a previous render's question cards.
  const failures=new Map()
  function rememberFailure(q){
    const root=q.parent??q.id
    const group=failures.get(root)
    if(group)group.push(q)
    else failures.set(root,[q])
  }
  for(const q of questions)if(q.status==='待复测' && !q.passed)rememberFailure(q)
  // A question may remain ungraded for many turns. Only the specific
  // user event requesting a grade can authorize a reply to resolve it.
  let {pending,awaiting,gradeRequest,helped,parked,hintFor,helpRequest,ask=false,takingNotes=false,request,legacyShared}=saved
  for (const row of added) {
    const copy = {...row}
    transcript.push(copy)
    if (row.who === 'user') {
      hintFor = undefined
      helpRequest = undefined
      request = undefined
      gradeRequest = undefined
      helped = undefined
      const meta = courseFromText(row.text)
      takingNotes = meta?.intent==='整理课堂笔记' || noteRequest(row.text)
      if (meta) {
        copy.start = meta
        legacyShared = undefined
      }
      const shared = /^【跨端复测 #([a-f0-9]{64})】/u.exec(meta?.topic ?? row.text)
      if (shared && !pending && !awaiting && !parked) {
        request = {source:row.id, sharedRetry:shared[1]}
        if (onDetachedReview || checkpoint) legacyShared = shared[1]
        ask = false
        continue
      }
      if (meta || takingNotes) continue
      const cmd = /^【(作答|先问老师|复测|跳过|我还不会|转为题卡|补充批改) #(\d+)】/u.exec(row.text)
      if (!cmd) {
        if(row.text===legacySupplement){
          // The old prompt allowed a follow-up quiz in this same reply.
          if(awaiting && !pending)gradeRequest={source:row.id,target:awaiting}
          continue
        }
        if(pending && !row.text.startsWith('【')){
          gradeRequest={source:row.id,target:pending,native:row}
          helpRequest={source:row.id,target:pending.id,text:row.text}
        }
        ask = !!pending
        continue
      }
      const target = map.get(Number(cmd[2]))
      const kind = cmd[1]
      copy.action = kind
      if (kind === '补充批改') {
        if(target?.status==='待批改')gradeRequest={source:row.id,target,supplement:true}
      } else if (kind === '转为题卡' && !pending) {
        const origin = transcript.find(m => m.who === 'teacher' && m.id === Number(cmd[2]))
        const q = origin && extractQuestion(origin.text,true)
        if (q && !target) add(origin,q)
        ask = true
      } else if (kind === '复测') {
        if (!target || target.status !== '待复测' || target.passed || parked || awaiting) continue
        const pause = /^【复测 #\d+】 先保留未答题 #(\d+)，/u.exec(row.text)
        const pauseId = pause ? Number(pause[1]) : undefined
        if (pauseId !== pending?.id || pending?.parent) continue
        request = {source:row.id, parent:target.parent ?? target.id, park:pending}
        ask = false
      } else if (target && target === pending) {
        if (kind === '先问老师') {
          copy.hintFor = hintFor = pending.id
          helpRequest={source:row.id,target:pending.id,text:row.text,tagged:true}
          ask = true
          continue
        }
        ask = false
        target.answer = row.text
        target.answeredAt = row.time
        target.confidence = kind === '作答' ? answerConfidence.exec(row.text)?.[1] : undefined
        target.status = kind === '跳过' ? '已跳过' : kind === '我还不会' ? '待复测' : '待批改'
        lastOutcomeId=kind==='作答'?null:target.id
        awaiting = kind === '作答' ? target : undefined
        if(awaiting)gradeRequest={source:row.id,target}
        helped = kind === '我还不会' ? target : undefined
        if(helped)rememberFailure(helped)
        pending = undefined
        if (!awaiting && parked) restore()
      }
      continue
    }
    if (hintFor != null) copy.hintFor = hintFor
    // Historical visible-only rows have no replyTo. Accept their immediate
    // reply, but never infer a retest from a later answer or a generic quiz.
    if (row.interrupted || (row.replyTo !== undefined && row.replyTo !== request?.source)) request = undefined
    if (row.interrupted || (row.replyTo !== undefined && row.replyTo !== gradeRequest?.source)) gradeRequest = undefined
    if (row.interrupted || (row.replyTo !== undefined && row.replyTo !== helpRequest?.source)) helpRequest = undefined
    if (row.interrupted) {
      takingNotes=false
      continue
    }
    const response = request
    const grading = gradeRequest
    if (!row.continues) request = gradeRequest = undefined
    const masked = teachingText(row.text)
    const result = gradeResponse(row,masked)
    const isNote = result.note || takingNotes
    // Only the complete, visible reply to this question can establish
    // assistance. A tool preamble, note or later turn cannot inherit it.
    if(helpRequest&&!row.continues){
      if(pending?.id===helpRequest.target&&!isNote&&!row.indented&&!result.example&&result.index===undefined){
        const reply=masked.slice(row.gradeStart??0)
        const kind=helpEvidence(helpRequest.text,reply,helpRequest.tagged)
        if(kind&&(!pending.help||pending.help.kind==='uncertain'||kind==='reference'))
          pending.help={kind,question:learnerText(helpRequest.text),reply:row.text.slice(row.gradeStart??0)}
      }
      helpRequest=undefined
    }
    if(!row.continues)takingNotes=false
    const valid = grading && result.eligible && !isNote
    if(result.previous!==undefined && (!valid || result.previous!==result.passed) && onIgnoredGrade){
      if(awaiting)onIgnoredGrade(awaiting,row,result.previous)
      else if(grading?.native)onIgnoredGrade({...grading.target,answer:grading.native.text,
        answeredAt:grading.native.time},row,result.previous)
    }
    if (isNote) {
      gradeRequest = undefined
      if(result.note)notes.push(row)
      continue
    }
    if (helped) {
      helped.feedback = row.text.slice(0,quizHeader.exec(masked)?.index ?? row.text.length).trim()
      helped = undefined
    }
    if (valid) {
      gradeRequest=undefined
      const {target,native}=grading
      if(native){
        target.answer=native.text
        target.answeredAt=native.time
        pending=undefined
        ask=false
      }
      if(result.passed && target.help && target.help.kind!=='uncertain')target.assisted=true
      target.status = result.passed && !target.assisted ? '正确' : '待复测'
      lastOutcomeId=target.id
      target.gradedAt = row.time
      const raw=row.text.slice(result.index)
      target.feedback = gradeFeedback(raw,masked.slice(result.index),quizHeader,option)
      onFeedback?.(target,raw)
      if (target.status==='待复测') rememberFailure(target)
      else if (target.parent) {
        for (const q of failures.get(target.parent) ?? []) q.passed = true
        failures.delete(target.parent)
      }
      // A teacher may have issued another card instead of grading the
      // retest. Completing that active card resumes the original draft.
      // A supplement for some older answer never displaces a live card.
      if (target===awaiting || native) {
        awaiting = undefined
        if (parked && !pending) restore()
      }
    }
    if (grading?.supplement || result.example) continue
    const quiz = extractQuestion(row.text,false,masked)
    const retest = quiz?.kind === '复测题' ? response : undefined
    if (quiz) request = undefined
    if (retest?.park && pending === retest.park && !ask && !parked) {
      parked = pending
      parked.status = '稍后作答'
      pending = undefined
    }
    if (!quiz && result.index===undefined && !pending && !awaiting && /[?？]|下列|请[回选写判简解计算说明]|^A[.、．]/mu.test(masked)) copy.canPractice = true
    if (quiz && !pending && !ask) add(copy,quiz,retest)
  }
  function add(row,q,retest) {
    lastOutcomeId=null
    pending = {...q,id:row.id,time:row.time,status:'待回答',parent:retest?.parent}
    if (retest?.sharedRetry) pending.sharedRetry = retest.sharedRetry
    // Older clients consumed the token on the next card regardless of turns.
    // Report that possible historical link for audit only, never for scoring.
    if (legacyShared && !retest && q.kind === '复测题') onDetachedReview?.({sharedRetry:legacyShared,id:row.id})
    legacyShared = undefined
    row.question = pending
    questions.push(pending)
    map.set(row.id,pending)
    awaiting = undefined
    ask = false
  }
  function restore() {
    pending = parked
    pending.status = '待回答'
    parked = undefined
    ask = false
  }
  const missed = questions.filter(q => q.status === '待复测' && !q.passed && !(q.parent && map.has(q.parent)))
  const ungraded=questions.filter(q=>q.status==='待批改')
  if(checkpoint){
    checkpoint.current={
      rows:prior?prior.rows.concat(added):added,questions,transcript,notes,
      pending,awaiting,gradeRequest,helped,parked,hintFor,helpRequest,ask,takingNotes,request,legacyShared,lastOutcomeId,
    }
    checkpoint.offset=offset
  }
  return {questions, transcript, pending, parked, missed, notes, ungraded, awaiting, lastOutcomeId, grading:awaiting??ungraded.at(-1)}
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
