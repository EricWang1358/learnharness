// Recognizing a verdict in stored content and accepting one as a grade
// are different operations. The former is also used for old-book repair
// and for excluding embedded feedback from teacher context.
const gradeHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)?(?:\*\*)?(?:批改|判定|判题|作答反馈|复测结果|反馈)[ \t]*[·\-|｜:： ]+[ \t]*(?:\*\*)?(需复习|需要复习|待复测|错误|部分正确|未通过|正确|通过|答对了|答错了)(?:\*\*|】)?(?:[ \t，,。！!：:]|$)/mu
const noteHeader = /^[ \t]{0,3}(?:#{1,6}[ \t]*|\*\*|【)(?:\*\*)?(?:课堂笔记|本课小结|课堂小结|学习笔记)/mu
export const legacySupplement='请核对上一次作答，按「### 批改 · 正确」或「### 批改 · 需复习」给出明确结论和依据。'
export const containsGrade=text=>gradeHeader.test(text)
export const noteRequest=text=>/^(?:【整理课堂笔记】|(?:请|帮我|请帮我)?(?:整理|保存|总结|生成)(?:一下)?(?:本次|这次|本课|本节课|今天)?的?(?:课堂|学习)?笔记)/u.test(text.trimStart())
const successful=match=>['正确','通过','答对了'].includes(match[1])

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
