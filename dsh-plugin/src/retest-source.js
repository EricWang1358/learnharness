import {containsGrade,extractQuestion} from './lesson.js'

const embeddedAnswer=/^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|【)?(?:参考答案|标准答案|正确答案|正确选项|参考解答|答案|解答|解析|批改|判题|反馈|判定|作答反馈|复测结果|作答|思路|answer|solution)(?:\*\*|】)?[ \t]*(?:[：:·#｜]|\r?$)/imu
const mixed=text=>containsGrade(text) || embeddedAnswer.test(text)
const incomplete={error:'原题记录不完整'}
const inconsistent={error:'原题题型记录不一致'}
const tooLong={error:'原题超出复测摘录长度限制'}

// Both the original-question picker and teacher variations use the same
// source policy. Work only with the original exercise. Never recover its
// mode, wording or options from a previous answer or the teacher's feedback.
export function reviewExercise({question,context,topic,options,multiple},limit=Infinity){
  if(typeof question!=='string' || !question.trim() ||
    [context,topic].some(v=>v!=null && typeof v!=='string'))return incomplete
  if([question,context,topic].some(v=>v?.length>limit))return tooLong
  if([question,context,topic].some(v=>v && mixed(v)))return {error:'原题混有答案或批改'}
  let prompt=question
  const title=/^### (?:摸底题|随堂题|复测题|练习题) · (单选|多选)(?:\r?\n|$)/u.exec(question)
  if(title){
    const multi=title[1]==='多选'
    if(multiple!=null && multiple!==multi)return inconsistent
    multiple=multi
    const card=extractQuestion(question)
    if(card?.choices.length){
      const labels=card.choices.map(c=>c.text)
      if(options!=null && JSON.stringify(options)!==JSON.stringify(labels))return inconsistent
      options=labels
      prompt=card.stem
    }else if(options==null)return incomplete
  }
  if(options==null && multiple===true)return incomplete
  if(options!=null){
    if(!Array.isArray(options) || options.length<2)return incomplete
    let size=0
    for(const option of options){
      if(typeof option!=='string' || !option.trim() || mixed(option))return incomplete
      size+=option.length
      if(size>limit)return tooLong
    }
  }
  return {prompt,options,multiple}
}
