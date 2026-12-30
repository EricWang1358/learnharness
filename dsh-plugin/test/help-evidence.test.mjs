import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'
import {messages,notebook,project,resultLabel,actionText} from '../src/lesson.js'
import {ledgerRows,pendingReviewCount,reviewTarget} from '../src/retest.js'
import {needsReview} from '../src/sync.js'
import {createLessonProjector,lessonProjection} from '../sync/plugin.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'

const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："算术"'
const quiz='### 随堂题 · 简答\n1+2 等于几？'
const failed='### 批改 · 需复习\n答案应为 3。'
const good='### 批改 · 正确\n计算正确。'
const user=(seq,content)=>({type:'user/message',seq,time:1000+seq,data:{source:{kind:'user'},content}})
const teacher=(seq,content)=>({type:'assistant/message',seq,time:1000+seq,data:{message:{content}}})
const original=[user(0,start),teacher(1,quiz),user(2,'【作答 #1】\n思路：4'),teacher(3,failed)]
const root=lessonProjection('original',original)
const key=root.attempts[0].id
const retry=[user(0,start),user(1,'【跨端复测 #'+key+'】请换题'),teacher(2,'### 复测题 · 简答\n4+5 等于几？')]
const helped=[...retry,user(3,'【先问老师 #2】先别判分\n给一步提示'),teacher(4,'把 4 拆成 3 和 1。'),
  user(5,'【作答 #2】\n把握度：70%\n思路：9'),teacher(6,good)]
const local=[...original,user(4,'【复测 #1】请换题'),teacher(5,'### 复测题 · 简答\n4+5 等于几？'),
  user(6,actionText('先问老师',{id:5},{thought:'给个提示'})),teacher(7,'先拆开 4。'),
  user(8,'【作答 #5】\n思路：9'),teacher(9,good)]
const ask=(request,reply,answer='【作答 #1】\n思路：3',grade=good)=>[...original.slice(0,2),
  user(2,request),teacher(3,reply),user(4,answer),teacher(5,grade)]
const replay=events=>project(messages(events.map(event=>({event}))).rows)

test('R04: a correct shared retry after one requested step stays pending and has only weak evidence',()=>{
  const snap=lessonProjection('retry',helped)
  assert.deepEqual(snap.attempts,[])
  assert.equal(snap.reviews[0].id,key)
  assert.equal(snap.reviews[0].review.outcome,'assisted')
  assert.equal(snap.mastery.at(-1).weak,true)
  assert.equal(snap.mastery.at(-1).correct,true)
  assert.equal(snap.mastery.at(-1).confidence,70)
  assert.equal(needsReview({...root.attempts[0],review:snap.reviews[0].review}),true)
  const state=replay(helped)
  assert.match(resultLabel(state.questions[0]),/提示后答对.*待复测/)
  assert.equal(state.questions[0].feedback,good)
  assert.equal(ledgerRows(state,[])[0].grade,'assisted')
  assert.match(notebook('数学',state),/提示后答对.*待复测/)
})

for(const [name,request,reply] of [
  ['marked hint','【先问老师 #1】\n还不明白','### 关键提示\n凑到十。'],
  ['native follow-up','请给我一步提示','先数出 1，再加 2。'],
  ['explicit solution','【先问老师 #1】\n给我参考答案','### 参考答案\n3。'],
  ['legacy answer','【先问老师 #1】\n不会','答案：3。'],
  ['explicit answer request','请直接告诉我答案','3。'],
  ['teacher discloses an answer','我还想再试一遍','正确答案是 3。'],
])test(name+' survives native answer submission and replay, without changing the pending draft binding',()=>{
  const events=ask(request,reply,'我算出 3。')
  const project=createLessonProjector()
  const card=project('example',events.slice(0,2)).pendingDraft
  for(const n of [3,4])assert.deepEqual(project('example',events.slice(0,n)).pendingDraft,card)
  const snap=project('example',events)
  assert.equal(snap.attempts[0].grade,'assisted')
  assert.equal(snap.attempts[0].answer,'我算出 3。')
  assert.deepEqual(snap,lessonProjection('example',events))
  const state=replay(events)
  assert.equal(pendingReviewCount(state,[]),1)
  assert.equal(reviewTarget(state,[]),'local/1')
})

for(const [name,request,reply] of [
  ['unit','【先问老师 #1】\n单位是什么？','米。'],
  ['clarification','【先问老师 #1】\n请给一步提示','### 题意澄清\n把答案写在横线上。'],
  ['refusal','【先问老师 #1】\n给一步提示','我不能透露答案。'],
  ['encouragement','【先问老师 #1】\n给一步提示','你先试试看。'],
  ['different card','【先问老师 #17】\n给一步提示','### 关键提示\n先加一。'],
  ['unmarked discussion','【先问老师 #1】\n不太理解','这要看具体情境。'],
  ['no reply','【先问老师 #1】\n给一步提示',''],
  ['note','【先问老师 #1】\n给一步提示','### 课堂笔记\n提示：这是历史记录。'],
  ['fenced example','【先问老师 #1】\n给一步提示','~~~\n### 关键提示\n先拆分。\n~~~'],
])test(name+' does not revoke a genuine grade',()=>{
  const events=ask(request,reply)
  const snap=lessonProjection('normal',events)
  assert.equal(snap.attempts[0].grade,'correct')
  assert.equal(snap.mastery.at(-1).weak,undefined)
  const q=replay(events).questions[0]
  if(name==='unmarked discussion')assert.match(resultLabel(q),/待核对/)
  else assert.equal(resultLabel(q),'正确')
})

test('interruption, a new turn, and a tool preamble cannot supply evidence for an old request',()=>{
  const events=ask('【先问老师 #1】\n给一步提示','### 关键提示\n先移项。')
  const cut=events.slice(0,3),tail=events.slice(4)
  for(const extra of [
    [{...events[3],data:{...events[3].data,interrupted:true}}],
    [{seq:15,type:'turn/end',data:{}},events[3]],
    [teacher(3,[{type:'text',text:'### 关键提示\n先移项。'},{type:'tool-call'},{type:'text',text:'### 题意澄清\n单位是米。'}])],
  ])assert.equal(lessonProjection('x',[...cut,...extra,...tail]).attempts[0].grade,'correct')
  const wrong=lessonProjection('x',[...events.slice(0,-1),teacher(5,failed)])
  assert.equal(wrong.attempts[0].grade,'incorrect')
  assert.equal(wrong.mastery.at(-1).correct,false)
})

test('a later independent variation alone closes a local miss, including after an appended checkpoint',()=>{
  const project=createLessonProjector()
  const first=project('local',local)
  assert.equal(first.attempts[0].review.outcome,'assisted')
  assert.equal(pendingReviewCount(replay(local),[]),1)
  const events=[...local,user(10,'【复测 #1】请换题'),teacher(11,'### 复测题 · 简答\n2+2？'),
    user(12,'【作答 #11】\n思路：4'),teacher(13,good)]
  const after=project('local',events)
  assert.deepEqual(after,lessonProjection('local',events))
  assert.equal(after.attempts[0].review.outcome,'independent')
  assert.equal(after.attempts[0].review.time,1013)
  assert.equal(pendingReviewCount(replay(events),[]),0)
  assert.equal(first.attempts[0].review.outcome,'assisted')
})

test('a hint survives a clarification and an explicit supplement, without affecting the following card',()=>{
  const events=[...ask('给个提示','先数出 1。').slice(0,4),
    user(4,'【先问老师 #1】\n单位？'),teacher(5,'### 题意澄清\n不需要单位。'),
    user(6,'【作答 #1】\n思路：3'),teacher(7,'### 随堂题 · 简答\n2+2？'),
    user(8,'【补充批改 #1】'),teacher(9,good),
    user(10,'【作答 #7】\n思路：4'),teacher(11,good)]
  const project=createLessonProjector()
  for(let i=1;i<events.length;i++)project('later',events.slice(0,i))
  const snap=project('later',events)
  assert.deepEqual(snap.attempts.map(q=>q.grade),['assisted','correct'])
  assert.deepEqual(snap,lessonProjection('later',events))
})

test('the shipped classroom shows a checkable original verdict, an actionable retry, and no automatic call',async t=>{
  const app=await fixture(t)
  const journal=app.bindings.get('甲').eventSource
  const show=async(request,reply)=>{
    const events=ask(request,reply)
    const first={...journal.getSnapshot().entries[0].event,seq:0}
    await act(async()=>journal.publish({entries:[first,...events.slice(1)].map(event=>({event}))}))
  }
  const grade=()=>app.shadow.querySelector('.record [data-grade]').textContent
  const retry=()=>[...app.shadow.querySelectorAll('button')].some(el=>el.textContent==='去复测')
  await show('【先问老师 #1】\n给一步提示','先数出 1。')
  assert.match(grade(),/提示后答对.*待复测/)
  assert.ok(retry())
  assert.match(app.shadow.querySelector('.record details').textContent,/先数出 1。/)
  await show('【先问老师 #1】\n这个怎么理解？','再想一想。')
  assert.match(grade(),/原判正确.*待核对/)
  assert.equal(retry(),false)
  await show('【先问老师 #1】\n单位是什么？','不需要单位。')
  assert.equal(grade(),'正确')
  assert.equal(retry(),false)
  assert.equal(app.prompts.length,0)
})

function bookFor(t){
  const dir=mkdtempSync(join(tmpdir(),'lh-help-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const workspace=join(dir,'workspace'),base=join(dir,'db')
  mkdirSync(workspace)
  return {
    book:fn=>withBook(workspace,fn,base),
    edit:fn=>{
      const db=new DatabaseSync(join(base,workspaceKey(workspace)+'.sqlite'))
      try{fn(db)}finally{db.close()}
    },
  }
}

// Produce the bytes that v3 clients formerly published, independently of
// the new reader's in-memory authorization and its private WeakSet.
function legacy(snap){
  const old=structuredClone(snap)
  for(const item of old.mastery)delete item.weak
  for(const q of old.attempts){
    if(q.grade==='assisted')q.grade='correct'
    if(q.review)q.review.outcome='independent'
  }
  for(const entry of old.reviews)entry.review.outcome='independent'
  return old
}
for(const [name,events] of [['local',local],['shared',helped],['initial',ask('给个提示','先数 1。')]])
  test('cold v3 replay of '+name+' assistance corrects only a verified publication and rejects downgrade',t=>{
    const {book}=bookFor(t)
    if(name==='shared')book(b=>b.publish(root))
    const fresh=lessonProjection(name,events)
    const old=legacy(fresh)
    const {course}=book(b=>b.publishPlugin(old))
    const view=()=>book(b=>b.view(course))
    const before=view()
    assert.equal(needsReview(before.attempts[0]),false)
    assert.ok(book(b=>b.publishPlugin(fresh)).hash)
    const after=view()
    assert.deepEqual(after.rows,before.rows)
    assert.equal(needsReview(after.attempts[0]),true)
    if(name!=='initial')assert.equal(after.attempts[0].review.outcome,'assisted')
    assert.equal(book(b=>b.publishPlugin(old)).hash,undefined)
    assert.deepEqual(view(),after)
  })

test('a different same-offset source or forged correction cannot rewrite grades',t=>{
  const {book}=bookFor(t)
  book(b=>b.publish(root))
  const fresh=lessonProjection('retry',helped)
  const old=legacy(fresh)
  old.reviews[0].review.answer='另一份回答'
  const {course}=book(b=>b.publishPlugin(old))
  const view=()=>book(b=>b.view(course))
  const before=view()
  for(const candidate of [fresh,structuredClone(fresh)]){
    assert.equal(book(b=>b.publishPlugin(candidate)).hash,undefined)
    assert.deepEqual(view(),before)
  }
})

test('correcting a hinted pass preserves a later independent alternative and an unproven historical winner',t=>{
  for(const proven of [true,false]){
    const {book,edit}=bookFor(t)
    const course=book(b=>b.publish(root))
    const fresh=lessonProjection('retry',helped)
    const old=legacy(fresh)
    book(b=>b.publish(old))
    const external={outcome:'independent',time:1200,answer:'后来独立完成'}
    if(proven)book(b=>b.review(course,key,external))
    else edit(db=>db.exec('DELETE FROM review_proof'))
    assert.ok(book(b=>b.publishPlugin(fresh)).hash)
    assert.deepEqual(book(b=>b.view(course)).attempts[0].review,proven?external:old.reviews[0].review)
  }
})
