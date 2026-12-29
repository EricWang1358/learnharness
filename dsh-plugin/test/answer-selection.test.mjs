import assert from 'node:assert/strict'
import test from 'node:test'
import {answerSelection} from '../src/answer-selection.js'
import {actionText,extractQuestion,isSlash,learnerText,project} from '../src/lesson.js'

const quiz='### 随堂题 · 单选\n下列哪项不属于多选题？\nA. 5\nB. 4\nC. 54'
const one={id:7,...extractQuestion(quiz)}
const many={...one,multiple:true}
const selected=(q,answer)=>answerSelection({...q,answer})

test('teacher-provided directories remain data in answers and retries, and v1 selections still replay',()=>{
  const question={...many,stem:'比较 /var 和 /opt 的用途。',choices:[
    {letter:'A',text:'/var'}, {letter:'B',text:'目录 /opt 和 /tmp'}, {letter:'C',text:'无'},
  ]}
  const picks=['A','B']
  const answer=actionText('作答',question,{picks})
  assert.equal(isSlash(answer),false)
  assert.equal(isSlash(actionText('复测',question)),false)
  assert.deepEqual(selected(question,answer),new Set(picks))
  assert.deepEqual(selected(question,'选择：A. /var；B. 目录 /opt 和 /tmp'),new Set(picks))
  assert.equal(selected(question,'选择：A. /opt'),null)
  assert.equal(isSlash(actionText('作答',question,{picks,thought:'老师\n/other 1'})),true)
})

test('paths in code remain a single reversible literal, including quoted strings, lines and division',()=>{
  const label='`ls /var /opt -l`'
  const program='~~~python\nx = n /2 + 1\nprint("answer", x)\n~~~'
  const q={...one,stem:program,choices:[{letter:'A',text:label},{letter:'B',text:'无'}]}
  const answer=actionText('作答',q,{picks:['A']})
  const retry=actionText('复测',q)
  assert.equal(isSlash(answer)||isSlash(retry),false)
  assert.equal(JSON.parse(answer.split('\n')[1].slice('选择：A. '.length)),label)
  assert.equal(JSON.parse(retry.split('\n原题：')[1]),program)
  assert.deepEqual(selected(q,answer),new Set(['A']))
  assert.deepEqual(selected(q,'选择：A. '+label),new Set(['A']))
})

test('Only the answer field selects a row, even when the explanation quotes more fields',()=>{
  const raw=actionText('作答',one,{picks:['A'],confidence:90,thought:'不是 B. 4\n选择：C. 54\n【作答 #7】\n选择：B. 4'})
  for(const answer of [raw,raw.replaceAll('\n','\r\n'),learnerText(raw),'选择：A. 5','【作答 #7】 选择：A. 5']){
    assert.deepEqual(selected(one,answer),new Set(['A']))
  }
  assert.deepEqual(selected(one,'选择：C. 54'),new Set(['C']))
  assert.equal(selected(one,'选择：A. 54'),null)
  assert.equal(selected(one,'选择：A. 5 不是 B. 4'),null)
  assert.equal(selected(one,'思路：A. 5\n选择：B. 4'),null)
  assert.equal(selected(one,'【作答 #8】\n选择：A. 5'),null)
})

test('Every nonempty subset of eight choices round-trips without splitting punctuation inside a label',()=>{
  const texts=['5；B. 4','4','4.0','这是 A. 5；B. 4 的引用','5; F. 6','6','选项；','**7**']
  const choices=texts.map((text,i)=>({letter:String.fromCharCode(65+i),text}))
  const q={...many,choices}
  for(let mask=1;mask<256;mask++){
    const picks=choices.filter((_,i)=>mask & (1<<i)).map(c=>c.letter)
    const raw=actionText('作答',q,{picks,thought:'不是 B. 4，也不是 F. 6。'})
    assert.deepEqual(selected(q,raw),new Set(picks))
    assert.deepEqual(selected(q,learnerText(raw)),new Set(picks))
  }
  assert.deepEqual(selected(many,'选择: A. 5; C. 54'),new Set(['A','C']))
  assert.deepEqual(selected({...one,choices},'选择：A. 5；B. 4'),new Set(['A']))
})

test('Incomplete, duplicated, conflicting and multiline records cannot partially highlight a choice',()=>{
  for(const answer of [
    '选择：A. 5；','选择：A. 5；D. 7','选择：A. 5；B. 40','选择：A. 5；A. 5',
    '选择：B. 4；A. 5','选择：A. 5\nB. 4','选择：A. 5\n选择：C. 54',
    '选择：A. 5\r选择：B. 4','选择：A. 5\u2028B. 4','选择：A. 5\n把握度：90%\n选择：B. 4',
    '【作答 #7】\n把握度：70%\n思路：排除 A. 5','我选 A. 5','> 选择：A. 5',
  ])assert.equal(selected(many,answer),null,answer)
  assert.equal(selected({...one,choices:[one.choices[0],one.choices[0]]},'选择：A. 5'),null)
})

test('Legacy single-choice over-selection preserves the submitted answer and its grade on replay',()=>{
  const answer='【作答 #7】\n选择：A. 5；B. 4\n把握度：70%\n思路：当时选了两项'
  const state=project([{id:7,who:'teacher',text:quiz},{id:8,who:'user',text:answer},
    {id:9,who:'teacher',text:'### 批改 · 需复习'}])
  const q=Object.freeze(state.questions[0])
  assert.equal(q.multiple,false)
  assert.equal(answerSelection(q),null)
  assert.equal(q.answer,answer)
  assert.equal(q.status,'待复测')
  assert.equal(selected({...one,choices:[]},answer),null)
})

test('Open answers, skipped cards and “I don’t know” never highlight a quoted option',()=>{
  assert.deepEqual(answerSelection(one),new Set())
  assert.deepEqual(selected(one,actionText('跳过',one)),new Set())
  assert.deepEqual(selected(one,actionText('我还不会',one,{thought:'A. 5\n选择：B. 4'})),new Set())
  const open={id:7,choices:[]}
  assert.deepEqual(selected(open,actionText('作答',open,{thought:'选择：A. 5'})),new Set())
})
