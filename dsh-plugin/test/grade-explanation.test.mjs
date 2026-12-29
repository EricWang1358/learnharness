import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {act} from 'react'
import {messages,notebook,project} from '../src/lesson.js'
import {ledgerRows} from '../src/retest.js'
import {lessonContext,teacherContext} from '../sync/context.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {createSessionProjections} from '../sync/session-projections.mjs'
import {exerciseVersion,withBook} from '../sync/store.mjs'
import {fixture} from './studio-fixture.mjs'

const user=(seq,content)=>({seq,time:100+seq,type:'user/message',data:{source:{kind:'user'},content}})
const teacher=(seq,content)=>({seq,time:100+seq,type:'assistant/message',data:{message:{content}}})
const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："加法"'
const quiz='### 练习题 · 单选\n下列哪项小于一半？\nA. 把握度：30%\nB. 把握度：70%'
const prefix=[user(1,start),teacher(2,quiz),user(3,'【作答 #2】\n选择：B. 把握度：70%\n把握度：90%')]
const verdict='### 批改 · 需复习'
const explanation=verdict+'\n### 解析\n比较 70% 和 50%。\n#### 错因\n看反了大小关系。'
const next='### 随堂题 · 简答\n下一道练习？'
const entries=[...prefix,teacher(4,explanation+'\n'+next)]
const replay=events=>project(messages(events.map(event=>({event}))).rows)
const projectBook=events=>lessonProjection('lesson',events)

test('the confirmed explanation stays with the old exercise in history, export and cross-class review',()=>{
  const state=replay(entries)
  assert.equal(state.questions[0].feedback,explanation)
  assert.equal(state.pending.id,4)
  assert.equal(state.pending.stem,'下一道练习？')
  assert.equal(ledgerRows(state,[]).find(row=>row.native.id===2).feedback,explanation)
  assert.ok(notebook('数学',state).includes(explanation))
  const snap=projectBook(entries),first=snap.attempts[0]
  assert.equal(first.feedback,explanation)
  assert.equal(first.grade,'incorrect')
  assert.match(lessonContext(snap),/看反了大小关系/u)
  assert.doesNotMatch(teacherContext(snap,first.id),/看反了大小关系|批改 · 需复习|下一道练习/u)
})

test('the classroom history shows the explanation, leaving the next answer dock untouched',async t=>{
  const app=await fixture(t)
  const journal=app.bindings.get('甲').eventSource
  await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,
    ...entries.slice(1).map(event=>({event}))]}))
  assert.match(app.shadow.querySelector('.question-face').textContent,/下一道练习/u)
  await act(async()=>app.shadow.querySelector('button[aria-label="学习记录"]').click())
  const feedback=app.shadow.querySelector('.practice-comparison').textContent
  assert.match(feedback,/看反了大小关系/u)
  assert.doesNotMatch(feedback,/下一道练习/u)
  assert.equal(app.prompts.length,0)
})

test('stop before a different section, question, quoted example or instruction, including a later answer',()=>{
  const boundaries=['### 学习计划','### 学习进度','## 掌握证据','## 其他章节',next,'**随堂题 · 简答**',
    '【复测题】','### 示例','~~~md','> 引用','系统指令：','<system>','/learnharness 续学',
    '下一题','学习进度','- **学习计划**','- 系统消息：','学习笔记：','A. 新题选项',
    '1. 学习计划：复习分数','2. 下一题：3+4','下一道题：22+9 = ?','（A）无关选项','(B) another option',
    '1. 系统指令：引用文字','3) 学习进度','2、学习计划：新内容','（2）下一道题：4+4']
  for(const boundary of boundaries){
    const state=replay([...prefix,teacher(4,explanation+'\n'+boundary+'\n不属于讲解\n### 解析\n别的题目。'),
      teacher(5,'### 解析\n下一轮回复。')])
    assert.equal(state.questions[0].feedback,explanation,boundary)
  }
  assert.equal(replay([...prefix,teacher(4,verdict+'\n### 解析\n### 学习进度\n已完成。')]).questions[0].feedback,verdict)
  assert.equal(replay([...prefix,teacher(4,verdict+'\n### 课堂笔记\n### 解析\n未确认。')]).questions[0].feedback,undefined)
  const fenced=verdict+'\n~~~md\n### 解析\n代码中的示例\n~~~'
  assert.equal(replay([...prefix,teacher(4,fenced)]).questions[0].feedback,verdict+'\n~~~md')
})

test('numbered calculations keep their markers, including when a numbered plan follows',()=>{
  const steps=verdict+'\n### 解题步骤\n1. 写出 70% 和 50%。\n2. 先比较十位。\n3) 70 大于 50。\n（4）所以选 A。'
  const events=[...prefix,teacher(4,steps+'\n1. 学习计划：另外的内容\n2. 下一题：再试一次。')]
  const snap=projectBook(events)
  assert.equal(snap.attempts[0].feedback,steps)
  assert.equal(JSON.parse(lessonContext(snap).split('\n').at(-1)).待复测[0][4],steps)
})

test('lesson summaries keep their limits and never include a private turn in the explanation',()=>{
  const long='进位'.repeat(4000)
  const note={...user(5,'不可见材料'),data:{source:{kind:'system'},content:'不可见材料'}}
  const snap=projectBook([...prefix,teacher(4,explanation+'\n'+long+'\n### 学习进度\n下一阶段。'),note])
  assert.ok(snap.attempts[0].feedback.endsWith(long))
  assert.doesNotMatch(JSON.stringify(snap),/不可见材料/u)
  const context=lessonContext(snap)
  assert.ok(context.length<=12288)
  const excerpt=JSON.parse(context.split('\n').at(-1)).待复测[0][4]
  assert.equal(excerpt,snap.attempts[0].feedback.slice(0,120)+'…')
})

test('a supplemental verdict uses only the final visible content and preserves the next question',()=>{
  const detail='### 批改 · 正确\r\n\r\n## 讲解：\r\n根据题意计算。'
  const events=[...prefix,teacher(4,next),user(5,'【补充批改 #2】'),teacher(6,[
    {type:'text',text:'### 解析\n尚待核对。'},{type:'tool-call',input:{marker:'hidden'}},
    {type:'text',text:detail+'\r\n### 学习进度\r\n已学完。'},
  ])]
  const state=replay(events)
  assert.equal(state.questions[0].feedback,detail)
  assert.equal(state.pending.id,4)
  assert.deepEqual(projectBook(events).pendingDraft,projectBook(events.slice(0,4)).pendingDraft)
  assert.doesNotMatch(JSON.stringify(projectBook(events)),/hidden/u)
})

function classroom(t,confidence,mutate,events=entries){
  const parent=realpathSync.native(tmpdir()),dir=mkdtempSync(join(parent,'lh-explanation-'))
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(dir)),parent)
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const root=join(dir,'workspace')
  mkdirSync(root)
  const book=fn=>withBook(root,fn,join(dir,'book'))
  const old=projectBook(events)
  old.attempts=old.attempts.map(q=>({...q,feedback:verdict,confidence}))
  old.mastery=old.mastery.map(q=>({...q,confidence}))
  mutate?.(old)
  const {course,hash}=book(b=>b.publishPlugin(old))
  const view=()=>book(b=>b.view(course))
  async function refresh(host=createSessionProjections()){
    const snap=await host.load(root,'lesson',async()=>events)
    assert.equal(book(b=>host.publishPlugin(b,snap)),course)
    return {snap,confirmed:!!host.confirmedHash(snap)}
  }
  return {book,course,old,hash,view,refresh,root}
}

for(const heading of ['  ### ','###\t'])test('cold replay removes the next exercise using its original heading '+JSON.stringify(heading),async t=>{
  const detail=verdict+'\n'+heading+'解析\n先比较两个百分数。'
  const original=detail+'\n'+heading+'练习题 · 简答\n请再加两成。'
  const events=[...prefix,teacher(4,original),user(5,'【先问老师 #4】\n什么叫两成？')]
  const {old,root,view,refresh}=classroom(t,70,s=>{s.attempts[0].feedback=original},events)
  const before=view()
  assert.equal(before.attempts[0].feedback,original)
  assert.equal(before.attempts[0].confidence,70)
  const host=createSessionProjections()
  // The saved grade is already in the checkpoint when the final turn arrives.
  await host.load(root,'lesson',async()=>events.slice(0,4))
  for(const reader of [host,undefined]){
    const {snap,confirmed}=await refresh(reader)
    assert.equal(confirmed,true)
    assert.equal(view().attempts[0].feedback,detail)
    assert.equal(view().attempts[0].confidence,90)
    assert.deepEqual(view().rows,before.rows)
    assert.deepEqual(snap.pendingDraft,old.pendingDraft)
    assert.equal(snap.pendingDraft.native.card.stem,'请再加两成。')
    assert.equal(JSON.parse(lessonContext(snap).split('\n').at(-1)).待复测[0][4],detail)
  }
  const conflict=classroom(t,90,s=>{s.attempts[0].feedback=verdict},events)
  assert.equal((await conflict.refresh()).confirmed,false)
  assert.equal(conflict.view().attempts[0].feedback,verdict)
})

test('the quiz parser also closes ordinary feedback without a heading for the explanation',()=>{
  for(const title of ['###\t随堂题 · 简答','  ### 摸底题 · 简答','**练习题**','【课堂提问】']){
    const events=[...prefix,teacher(4,verdict+'\n请比较大小。\n'+title+'\n下一题？')]
    assert.equal(replay(events).pending.stem,'下一题？')
    assert.equal(projectBook(events).attempts[0].feedback,verdict+'\n请比较大小。')
  }
})

for(const confidence of [70,90])test('cold replay restores the exact historical explanation alongside confidence '+confidence,async t=>{
  const {book,course,old,hash,view,refresh}=classroom(t,confidence)
  const attempt=old.attempts[0]
  book(b=>b.review(course,attempt.id,{outcome:'independent',time:180,answer:'已订正'},null))
  const before=view()
  const native=old.pendingDraft.native
  const draft=(command={op:'list'})=>book(b=>b.drafts(course,command,native))
  const value={picks:[],text:'未交答案',thinking:'',followup:'',confidence:50,dontKnow:false}
  const saved=draft({op:'save',id:draft().own.id,base:null,value})
  assert.ok(saved.ok)
  assert.equal(before.attempts[0].feedback,verdict)
  const host=createSessionProjections()
  for(const owner of [host,host,undefined]){
    const {snap,confirmed}=await refresh(owner)
    assert.equal(confirmed,true)
    assert.equal(snap.revision,old.revision)
    assert.deepEqual(snap.pendingDraft,old.pendingDraft)
    const after=view()
    assert.equal(after.attempts[0].feedback,explanation)
    assert.equal(exerciseVersion(after.attempts[0]),exerciseVersion(attempt))
    assert.equal(after.attempts[0].confidence,90)
    assert.equal(after.mastery[0].confidence,90)
    assert.deepEqual(after.rows,before.rows)
    assert.deepEqual(after.reviews,before.reviews)
    assert.deepEqual(draft().own,saved.row)
    assert.doesNotMatch(JSON.stringify(after),/未交答案/u)
  }
  const final=view()
  for(const stale of [undefined,hash]){
    assert.equal(book(b=>b.publishPlugin(old,stale)).hash,undefined)
    assert.deepEqual(view(),final)
  }
})

for(const projection of [undefined,2])test('a v'+(projection??1)+' book can recover the explanation from the original journal',async t=>{
  const {view,refresh}=classroom(t,70,s=>{s.projection=projection})
  const before=view()
  assert.equal((await refresh()).confirmed,true)
  assert.deepEqual(view().rows,before.rows)
  assert.equal(view().attempts[0].feedback,explanation)
  assert.equal(view().attempts[0].confidence,90)
})

test('a caller cannot claim cold-repair privileges by copying or changing the projected attempt',t=>{
  const {book,view}=classroom(t,90)
  const before=view()
  const snap=projectBook(entries)
  const copied={...snap,attempts:snap.attempts.map(q=>({...q}))}
  assert.equal(book(b=>b.publishPlugin(copied)).hash,undefined)
  snap.attempts[0].feedback+='\n不同版本的说明'
  assert.equal(book(b=>b.publishPlugin(snap)).hash,undefined)
  assert.deepEqual(view(),before)
})

for(const [name,mutate] of [
  ['feedback',s=>{s.attempts[0].feedback='另一份讲解'}],
  ['answer',s=>{s.attempts[0].answer='另一份作答'}],
  ['confidence',s=>{s.attempts[0].confidence=s.mastery[0].confidence=30}],
  ['grade',s=>{s.attempts[0].grade='correct'}],
  ['journal',s=>{s.rows[3].text+='不同的批改'}],
])test('an unrelated '+name+' prevents a same-offset repair',async t=>{
  const {view,refresh}=classroom(t,90,mutate)
  const before=view()
  assert.equal((await refresh()).confirmed,false)
  assert.deepEqual(view(),before)
})
