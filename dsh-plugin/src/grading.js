// Recognizing a verdict in stored content and accepting one as a grade
// are different operations. The former is also used for old-book repair
// and for excluding embedded feedback from teacher context.
const gradeHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)?(?:\*\*)?(?:批改|判定|判题|作答反馈|复测结果|反馈)[ \t]*[·\-|｜:： ]+[ \t]*(?:\*\*)?(需复习|需要复习|待复测|错误|部分正确|未通过|正确|通过|答对了|答错了)(?:\*\*|】)?(?:[ \t，,。！!：:]|$)/mu
const noteHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)(?:\*\*)?(?:课堂笔记|本课小结|课堂小结|学习笔记)/mu
export const legacySupplement='请核对上一次作答，按「### 批改 · 正确」或「### 批改 · 需复习」给出明确结论和依据。'
export const containsGrade=text=>gradeHeader.test(text)
export const noteRequest=text=>/^(?:【整理课堂笔记】|(?:请|帮我|请帮我)?(?:整理|保存|总结|生成)(?:一下)?(?:本次|这次|本课|本节课|今天)?的?(?:课堂|学习)?笔记)/u.test(text.trimStart())
const successful=match=>['正确','通过','答对了'].includes(match[1])

const nextHeading=/\n[ \t]{0,3}(?=#{1,6}[ \t])/u
const explanation=/^#{1,6}[ \t]+(?:解析|讲解|错因|依据|解题思路|解题步骤|参考解答)[ \t]*[：:]?$/u
const listMarker=/^(?:[-*+][ \t]+|[（(]?\d+[.)）、．][ \t]*)/u
const markup=/^(?:#|【|\*\*|>|~{3}|\x60{3}|<|\[|\/|---)/u
const section=/^(?:system|developer|assistant|user|tool|系统(?:消息|指令|提示词?)?|学习计划|学习进度|掌握证据|课堂笔记|学习笔记|下一(?:道)?题|随堂题|练习题|复测题|摸底题)(?=[\s:：·（(]|$)/iu

function outside(line,option){
  // A numbered calculation belongs to the answer. Inspect only what
  // follows its number and keep the original numbering in the excerpt.
  const content=line.trim().replace(listMarker,'')
  return markup.test(content)||section.test(content)||option.test(content)
}

// Only extend a verified verdict into adjacent, explicitly named sections
// of this same final response. Do not follow a later heading past a new
// question, a quoted example or an instruction. Preserve original offsets.
export function gradeFeedback(raw,masked,quizHeader,option){
  // Use exactly the same question and option boundaries as the answer dock.
  const text=raw.slice(0,quizHeader.exec(masked)?.index)
  const first=nextHeading.exec(text)
  if(!first)return text.trim()
  const offset=first.index+first[0].length
  const before=text.slice(0,offset)
  if(masked[offset]!=='#'||before.split('\n').slice(1).some(line=>outside(line,option)))return before.trim()
  let end=offset
  for(const match of text.slice(offset).matchAll(/^.*$/gmu)){
    const line=match[0].trim()
    if(!line||explanation.test(line))continue
    if(outside(line,option))break
    end=offset+match.index+match[0].length
  }
  return text.slice(0,end).trim()
}

// Only a single, standalone verdict on the first nonblank line can own a
// score. Check the unmasked prefix so a fenced or quoted example cannot
// turn a subsequent header into the first line. A note always stays a note.
export function gradeResponse(row,masked){
  const note=noteHeader.test(masked)
  const start=row.gradeStart??0
  const example=/^[ \t]{0,3}#{1,6}[ \t]*(?:格式示例|示例|举例|引用|样例)(?:[ \t：:]|$)/mu.test(masked.slice(start))
  const first=gradeHeader.exec(masked)
  if(!first)return {note,example}
  const previous=successful(first)
  const match=start ? gradeHeader.exec(masked.slice(start)) : first
  if(!match)return {note,example,previous}
  const index=start+match.index
  const end=index+match[0].length
  const eligible=!note && !row.indented && !row.continues && !row.text.slice(start,index).trim() &&
    /^[ \t]*(?:\r?\n|$)/u.test(masked.slice(end)) && !containsGrade(masked.slice(end))
  return {note,example,previous,passed:successful(match),eligible,index}
}
