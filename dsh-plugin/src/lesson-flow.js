import {courseFromText,isSlash} from './lesson.js'
import {validBinding} from './course-files.js'

export const formats=['单选','多选','简答']

// Older launchers parse one JSON string per line. JSON.stringify keeps
// Unicode line/paragraph separators literal, but the old parser treats
// them as record boundaries. Escape both without changing the decoded text.
export function serializeTopic(topic) {
  return JSON.stringify(topic).replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029')
}

// Keep the host's first message parseable by older clients. A topic is
// always a JSON field, even when the learner pasted newlines or $&.
export function openingRequest(setup,topic) {
  const original=courseFromText(setup)
  if(!original || !validBinding({...original,topic}) || isSlash(topic))
    throw Error('请核对课程信息，移除主题中独立的斜杠命令后再开始。')
  return setup.replace(/^本次主题：.*$/mu,()=> '本次主题：'+serializeTopic(topic))
}

export function messageFor({setup,thought,format,next}) {
  const text=thought.trim()
  if(isSlash(text))throw Error('课堂内容含有独立的斜杠指令，请删去该指令或在 DSH 会话中直接使用。')
  if(!setup&&!text&&!format&&!next)return ''
  if(setup&&!text&&!format)return setup
  const subject=setup?courseFromText(setup)?.topic:''
  const question=formats.includes(format)?'请出一道'+format+'题，先不显示答案。':''
  const topic=[subject,text,question].filter(Boolean).join('\n')
  if(setup)return openingRequest(setup,topic)
  return topic||'请接着上一段讲解继续，给我一道随堂题，先不显示答案。'
}

// A parked exercise can finish after a newer retest. The same confirmed
// outcome drives both classroom shortcuts. Only legacy projections omit
// the ID. An explicit null means there is no completed question to use.
export function latestOutcome({questions,lastOutcomeId}){
  if(lastOutcomeId===null)return
  const tail=questions.at(-1)
  return lastOutcomeId===undefined||tail?.id===lastOutcomeId?tail:
    questions.find(q=>q.id===lastOutcomeId)
}

// Advance only from a completed exercise. In particular never let a bare
// Enter skip an ungraded or suspended exercise or extend a retest.
export function nextProblem(state) {
  const last=latestOutcome(state)
  const turn=state.transcript.at(-1)
  return turn?.who==='teacher' && !turn.interrupted && !turn.continues &&
    !!last && !state.pending && !state.awaiting && !state.parked &&
    !state.ungraded.length && !last.parent && !last.sharedRetry && last.kind!=='复测题' &&
    (last.status==='正确'||last.status==='待复测'||last.status==='已跳过')
}
