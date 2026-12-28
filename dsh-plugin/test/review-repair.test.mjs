import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createSync} from '../sync/host.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'
import {sharedQuestion,needsReview} from '../src/sync.js'
import {actionText} from '../src/lesson.js'

const directory='DSHLearn/代数'
const start='/learnharness 续学\n课程名："代数"\n课程目录："DSHLearn/代数"\n本次主题："函数"'
const user=(seq,text)=>({seq,time:1000+seq,type:'user/message',data:{source:{kind:'user'},content:text}})
const teacher=(seq,text)=>({seq,time:1000+seq,type:'assistant/message',data:{message:{content:text}}})
const q={id:2,stem:'2+3 等于多少？',choices:[]}
const first=[user(1,start),teacher(2,'### 随堂题 · 简答\n'+q.stem),user(3,actionText('作答',q,{thought:'4'})),teacher(4,'### 批改 · 需复习')]
const later=[teacher(6,'暂时无法复测。'),user(7,'继续学习'),teacher(8,'### 随堂题 · 简答\n正方形有几条边？'),
  user(9,actionText('作答',{id:8,choices:[]},{thought:'4'})),teacher(10,'### 批改 · 正确')]
const events=[...first,user(5,actionText('复测',q)),...later]
const source='lesson'
const snap=lessonProjection(source,events)
const [original,other]=snap.attempts
const falsePass={time:other.time,answer:other.answer,outcome:'independent'}

// Simulate the v1 payload that omitted an unrelated new attempt and embedded
// its successful verdict in the first attempt as well as the review table.
const legacy={...snap,projection:undefined,attempts:[{...original,review:falsePass}]}
function fixture(t) {
  const temp=fs.realpathSync.native(os.tmpdir())
  const folder=fs.mkdtempSync(path.join(temp,'lh-repair-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(folder)),temp)
    fs.rmSync(folder,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(folder,'work'),base=path.join(folder,'db')
  fs.mkdirSync(root)
  const book=fn=>withBook(root,fn,base)
  const ws={id:'ws',path:root,sessionIds:[source]}
  const session={header:{cwd:root,id:source},readEvents:async()=>events}
  const api=createSync({workspaceRegistry:{get:()=>ws,list:()=>[ws],archivedSessionIds:[]},
    get:()=>({get:id=>id===source?session:null})},base)
  const call=payload=>api.request({action:'view',workspaceId:ws.id,workspacePath:root,directory,sessionId:source,...payload})
  return {book,call,dbFile:path.join(base,workspaceKey(root)+'.sqlite')}
}

test('Same journal can reproject v1 once. Preview is non-destructive, decisions are scoped, versioned, reversible and durable',async t=>{
  const {book,call,dbFile}=fixture(t)
  const id=book(b=>b.publish(legacy))
  const v1=book(b=>b.view(id))
  assert.equal(v1.attempts.length,1)
  const firstView=await call()
  const [preview]=firstView.corrections
  assert.deepEqual(firstView.passed,[q.id])
  assert.equal(preview.action,'pending')
  assert.equal(preview.question,q.stem)
  assert.equal(preview.alternate,other.question)
  assert.equal(preview.answer,other.answer)
  assert.notEqual(firstView.version,v1.version)
  assert.deepEqual(book(b=>b.reviews(id))[original.id],falsePass)
  assert.equal(book(b=>b.view(id)).attempts.length,2)
  assert.deepEqual(await call({version:firstView.version}),{unchanged:true})
  const request={action:'review-decision',version:firstView.version,courseId:id,serial:preview.serial,decision:'correct'}
  for(const invalid of [{courseId:'other'},{directory:'DSHLearn/其他'},{sessionId:undefined},{decision:'invalid'},{serial:0},{version:v1.version}]){
    await assert.rejects(call({...request,...invalid}))
  }
  assert.deepEqual(book(b=>b.reviews(id))[original.id],falsePass)
  const corrected=await call(request)
  assert.deepEqual(corrected.passed,[])
  assert.equal(corrected.corrections[0].action,'correct')
  assert.notEqual(corrected.version,firstView.version)
  await assert.rejects(call(request))
  book(b=>{
    assert.equal(b.reviews(id)[original.id],undefined)
    assert.deepEqual(b.view(id).attempts.filter(needsReview).map(q=>q.id),[original.id])
    b.publish(legacy)
    b.publish(snap)
    assert.equal(b.view(id).attempts.length,2)
    assert.equal(b.reviews(id)[original.id],undefined)
  })
  const undo=await call({...request,version:corrected.version,serial:corrected.corrections[0].serial,decision:'undo'})
  assert.deepEqual(undo.passed,[q.id])
  assert.deepEqual(book(b=>b.reviews(id))[original.id],falsePass)
  const db=new DatabaseSync(dbFile,{readOnly:true})
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
    assert.deepEqual(db.prepare('SELECT action FROM review_repair ORDER BY serial').all().map(r=>r.action),['pending','correct','undo'])
  } finally {db.close()}
})

test('A failed audit write rolls the review and its decision back together, including on undo',t=>{
  const {book,dbFile}=fixture(t)
  const id=book(b=>b.publish(legacy))
  book(b=>b.publish(snap))
  function fault(on){
    const db=new DatabaseSync(dbFile)
    try{
      db.exec(on ? `CREATE TRIGGER reject_event BEFORE INSERT ON review_repair
        BEGIN SELECT RAISE(ABORT,'audit unavailable'); END` : 'DROP TRIGGER reject_event')
    }finally{db.close()}
  }
  for(const decision of ['correct','undo']){
    const before=book(b=>b.view(id))
    const preview=book(b=>b.corrections(id))
    const write=()=>book(b=>b.decide(id,before.version,preview[0].serial,decision))
    fault(true)
    assert.throws(write,/audit unavailable/u)
    assert.deepEqual(book(b=>b.view(id)),before)
    assert.deepEqual(book(b=>b.corrections(id)),preview)
    fault(false)
    write()
    assert.notEqual(book(b=>b.version(id)),before.version)
  }
  assert.deepEqual(book(b=>b.reviews(id))[original.id],falsePass)
})

test('A later real pass supersedes a correction. Undo cannot erase it or replay a withdrawn pass',t=>{
  const {book}=fixture(t)
  const id=book(b=>b.publish(legacy))
  book(b=>{
    b.publish({...snap,revision:snap.revision+1})
    const [entry]=b.corrections(id)
    b.decide(id,b.version(id),entry.serial,'correct')
    const [after]=b.corrections(id)
    const actual={time:2000,outcome:'independent',answer:'已独立答出 5'}
    b.publish({...legacy,revision:20})
    assert.equal(b.reviews(id)[original.id],undefined)
    assert.ok(needsReview(b.view(id).attempts[0]))
    b.review(id,original.id,actual,null)
    assert.deepEqual(b.corrections(id),[])
    assert.throws(()=>b.decide(id,b.version(id),after.serial,'undo'))
    assert.deepEqual(b.view(id).attempts[0].review,actual)
  })
})

test('A valid old pass and a changed transcript cannot be guessed away. A retained decision survives reopening',t=>{
  const {book}=fixture(t)
  const id=book(b=>b.publish(legacy))
  book(b=>{
    const version=b.version(id)
    b.publish({...snap,rows:snap.rows.map(r=>({...r,text:'replaced'}))})
    assert.equal(b.version(id),version)
    assert.deepEqual(b.corrections(id),[])
    b.publish(snap)
    const [entry]=b.corrections(id)
    b.decide(id,b.version(id),entry.serial,'keep')
  })
  assert.equal(book(b=>b.corrections(id))[0].action,'keep')
  const otherSource=lessonProjection('independent',events)
  const old={...otherSource,projection:undefined,attempts:[{...otherSource.attempts[0],review:{...falsePass,answer:'来自另一次有效复测'}}]}
  book(b=>{
    b.publish(old)
    b.publish(otherSource)
    assert.equal(b.corrections(id).length,1)
    assert.equal(b.reviews(id)[old.attempts[0].id].answer,'来自另一次有效复测')
  })
})

test('A shared retest consumed after a new user intent is independent. The original remote question may be corrected only on an exact match',t=>{
  const {book}=fixture(t)
  const id=book(b=>b.publish(lessonProjection(source,first)))
  const shared=[user(1,start),user(5,sharedQuestion(original.id)),...later]
  shared[4]=teacher(8,'### 复测题 · 简答\n正方形有几条边？')
  const current=lessonProjection('remote',shared)
  assert.equal(current.attempts.length,1)
  assert.equal(current.reviews.length,0)
  book(b=>{
    b.publish({...current,projection:undefined,attempts:[],reviews:[{id:original.id,review:falsePass}]})
    b.publish(current)
    const [entry]=b.corrections(id)
    assert.equal(entry.question,q.stem)
    b.decide(id,b.version(id),entry.serial,'correct')
    assert.deepEqual(b.view(id).attempts.filter(needsReview).map(q=>q.id),[original.id])
  })
})

test('A genuine later pass already in the first replay replaces a misattributed answer without exposing a stale decision',t=>{
  const {book}=fixture(t)
  const id=book(b=>b.publish(legacy))
  const current=lessonProjection(source,[...events,user(11,actionText('复测',q)),
    teacher(12,'### 复测题 · 简答\n1+4 等于多少？'),
    user(13,actionText('作答',{id:12,choices:[]},{thought:'5'})),teacher(14,'### 批改 · 正确')])
  const real=current.attempts[0].review
  assert.equal(real.time,1014)
  book(b=>b.publish(current))
  assert.deepEqual(book(b=>b.reviews(id))[original.id],real)
  assert.deepEqual(book(b=>b.corrections(id)),[])
  assert.deepEqual(book(b=>b.view(id)).attempts.filter(needsReview),[])
})

test('A preview includes both option lists, but ambiguous evidence is left untouched',t=>{
  for(const ambiguous of [true,false]){
    const {book}=fixture(t)
    const id=book(b=>b.publish(legacy))
    const attempts=[{...original,options:['3','5']},{...other,options:['四条','五条']}]
    if(ambiguous)attempts.push({...other,id:'b'.repeat(64)})
    book(b=>b.publish({...snap,attempts}))
    const previews=book(b=>b.corrections(id))
    assert.equal(previews.length,ambiguous?0:1)
    assert.deepEqual(book(b=>b.reviews(id))[original.id],falsePass)
    if(!ambiguous){
      assert.match(previews[0].question,/B\. 5/u)
      assert.match(previews[0].alternate,/A\. 四条/u)
    }
  }
})
