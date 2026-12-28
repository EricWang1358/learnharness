import assert from 'node:assert/strict'
import test from 'node:test'
import {legacySupplement} from '../src/grading.js'
import {project} from '../src/lesson.js'
import {extendsRows} from '../src/message-rows.js'

const teacher=(id,text,extra)=>({id,time:id*10,who:'teacher',text,...extra})
const user=(id,text)=>({id,time:id*10,who:'user',text})
const answer=(id,target)=>user(id,'【作答 #'+target+'】\n把握度：70%\n思路：4')
const quiz='### 随堂题 · 简答\n2+3？'
const retest='### 复测题 · 简答\n3+3？'
const fail='### 批改 · 需复习\n核对个位。'
const pass='### 批改 · 正确\n计算无误。'
const note='### 课堂笔记\n示例\n'+pass
const shared='【跨端复测 #'+'a'.repeat(64)+'】请换一个例子。'

function replay(rows,audit,checkpoint){
  return project(rows,entry=>audit.push(entry),
    (q,row,passed)=>audit.push({id:q.id,answer:q.answer,row:row.id,passed}),checkpoint)
}

// Compare after *every* event, not just the final answer. Each old result
// stays in use while the new one is computed, as in a React transition.
function prefixes(rows){
  const checkpoint={},audit=[]
  let result
  for(let n=1;n<=rows.length;n++){
    const input=structuredClone(rows.slice(0,n))
    const expectedLog=[]
    const expected=replay(input,expectedLog)
    const previous=result,before=structuredClone(previous)
    result=replay(input,audit,checkpoint)
    assert.equal(checkpoint.offset,n-1)
    assert.deepEqual(result,expected,'state at prefix '+n)
    assert.deepEqual(audit,expectedLog,'only new audit events at prefix '+n)
    assert.deepEqual(previous,before,'old state changed at prefix '+n)
    for(const q of result.questions){
      assert.equal(result.transcript.find(row=>row.id===q.id)?.question,q)
    }
    for(const q of [result.pending,result.parked,result.awaiting,result.grading,...result.missed,...result.ungraded]){
      if(q)assert.ok(result.questions.includes(q))
    }
  }
  return {result,audit}
}

test('incremental retest preserves the parked question through tools, hints, grading and native replies',()=>{
  const {result}=prefixes([
    teacher(1,quiz),answer(2,1),teacher(3,fail+'\n'+quiz,{replyTo:2}),
    user(4,'【复测 #1】 先保留未答题 #3，请换个例子。'),
    teacher(5,'查找中',{replyTo:4,continues:true}),teacher(6,retest,{replyTo:4}),
    user(7,'【先问老师 #6】怎么理解？'),teacher(8,'先从个位算起。'),
    answer(9,6),teacher(10,'核对中',{replyTo:9,continues:true}),teacher(11,pass,{replyTo:9}),
    user(12,'5'),teacher(13,pass,{replyTo:12}),
  ])
  assert.equal(result.questions[0].passed,true)
  assert.equal(result.questions[1].answer,'5')
  assert.equal(result.questions[2].parent,1)
  assert.equal(result.transcript[7].hintFor,6)
})

test('manual conversion, help feedback, skips and note intent never mutate an earlier transcript',()=>{
  const {result}=prefixes([
    teacher(1,'2+2 等于多少？'),user(2,'【转为题卡 #1】'),teacher(3,'等待提交。'),
    user(4,'【我还不会 #1】'),teacher(5,'用手指数一数。\n'+quiz),
    user(6,'【跳过 #5】'),user(7,'【整理课堂笔记】'),
    teacher(8,'读取中。',{continues:true}),teacher(9,quiz),teacher(10,note),
  ])
  assert.equal(result.questions.length,2)
  assert.equal(result.questions[0].feedback,'用手指数一数。')
  assert.equal(result.questions[1].status,'已跳过')
  assert.equal(result.notes.length,1)
})

test('late supplements, unanswered cards and old verdict examples retain only one audit event',()=>{
  const {result,audit}=prefixes([
    teacher(1,quiz),answer(2,1),teacher(3,note),teacher(4,quiz),
    answer(5,4),teacher(6,'稍后批改。'),user(7,legacySupplement),teacher(8,pass+'\n'+quiz),
    user(9,'【补充批改 #1】'),teacher(10,fail+'\n'+quiz),
    user(11,'我的答案是 5'),teacher(12,pass,{interrupted:true}),teacher(13,pass),
  ])
  assert.deepEqual(result.questions.map(q=>q.status),['待复测','正确','待回答'])
  assert.deepEqual(audit.map(item=>item.row),[3])
})

test('expired and genuine shared retests remain distinct with fresh callback functions on every append',()=>{
  const {result,audit}=prefixes([
    user(1,shared),teacher(2,'暂时无法出题。'),user(3,'继续。'),teacher(4,retest),
    answer(5,4),teacher(6,fail),user(7,shared),teacher(8,retest,{replyTo:7}),
    answer(9,8),teacher(10,pass,{replyTo:9}),
  ])
  assert.equal(result.questions[0].sharedRetry,undefined)
  assert.equal(result.questions[1].sharedRetry,'a'.repeat(64))
  assert.deepEqual(audit,[{sharedRetry:'a'.repeat(64),id:4}])
})

test('same-length edits, reordered prefixes, rollback and hidden metadata changes force full replay',()=>{
  const rows=[teacher(1,quiz),answer(2,1),teacher(3,note),teacher(4,quiz)]
  const checkpoint={}
  const before=replay(rows,[],checkpoint)
  assert.ok(!extendsRows(rows,structuredClone(rows)))
  rows[2].text=note.replace('正确','需复习')
  assert.equal(before.notes[0].text,note)
  const check=()=>{
    const actual=[],expected=[]
    assert.deepEqual(replay(rows,actual,checkpoint),replay(rows,expected))
    assert.equal(checkpoint.offset,0)
    assert.deepEqual(actual,expected)
  }
  check()
  rows[1].time++
  rows.push(answer(5,4))
  check()
  rows[2].indented=true
  rows.push(teacher(6,pass))
  check()
  rows.reverse()
  rows.push(teacher(7,quiz))
  check()
  rows.splice(1)
  check()
})

test('a throwing audit callback leaves the checkpoint retryable and never replays an earlier callback',()=>{
  const input=[teacher(1,quiz),answer(2,1),teacher(3,note)]
  const checkpoint={},audit=[]
  replay(input,audit,checkpoint)
  input.push(teacher(4,note))
  const reject=(_q,row)=>{throw Error('ignored '+row.id)}
  assert.throws(()=>project(input,undefined,reject,checkpoint),/ignored 4/u)
  const accepted=replay(input,audit,checkpoint)
  assert.equal(checkpoint.offset,3)
  assert.deepEqual(audit.map(item=>item.row),[3,4])
  assert.deepEqual(accepted,project(input))
})

test('a successful variation closes only its own failed attempts, including pre-checkpoint help',()=>{
  const {result}=prefixes([
    teacher(1,quiz),user(2,'【我还不会 #1】'),teacher(3,'先看个位。'),
    user(4,'【复测 #1】'),teacher(5,retest),answer(6,5),teacher(7,fail),
    teacher(8,quiz),answer(9,8),teacher(10,fail),
    user(11,'【复测 #5】'),teacher(12,retest),user(13,'【我还不会 #12】'),teacher(14,'先估算。'),
    user(15,'【复测 #12】'),teacher(16,retest),answer(17,16),teacher(18,pass),
  ])
  assert.deepEqual(result.questions.filter(q=>q.passed).map(q=>q.id),[1,5,12])
  assert.deepEqual(result.missed.map(q=>q.id),[8])
  assert.equal(result.questions.at(-1).status,'正确')
})

test('late grading of an earlier variation does not pass a different pending root',()=>{
  const {result}=prefixes([
    teacher(1,quiz),answer(2,1),teacher(3,fail),
    user(4,'【复测 #1】'),teacher(5,retest),answer(6,5),teacher(7,quiz),
    user(8,'【我还不会 #7】'),teacher(9,'继续练习。'),
    user(10,'【补充批改 #5】'),teacher(11,pass),
  ])
  assert.deepEqual(result.questions.filter(q=>q.passed).map(q=>q.id),[1])
  assert.deepEqual(result.missed.map(q=>q.id),[7])
})
