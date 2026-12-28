import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {sharedQuestion} from '../src/sync.js'
import {createSync} from '../sync/host.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {digest,withBook,workspaceKey} from '../sync/store.mjs'

const directory='DSHLearn/数学'
const start=topic=>'/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题：'+JSON.stringify(topic)
const journal=(time,...rows)=>rows.map((content,seq)=>seq%2 ?
  {type:'assistant/message',seq,time:time+seq,data:{message:{content}}} :
  {type:'user/message',seq,time:time+seq,data:{source:{kind:'user'},content}})
const pass={time:204,answer:'思路：6',outcome:'independent'}

function fixture(t,desktop=false){
  const parent=fs.realpathSync.native(os.tmpdir())
  const home=fs.mkdtempSync(path.join(parent,'lh-review-writers-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),parent)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(home,'workspace'),base=path.join(home,'book'),other=path.join(home,'other')
  fs.mkdirSync(root)
  const local=journal(101,start('运算'),'### 随堂题 · 简答\n2+3？','【作答 #1】\n思路：4','### 批改 · 需复习')
  const key=desktop?digest('desktop-question'):lessonProjection('local',local).attempts[0].id
  const remote=journal(201,start(sharedQuestion(key)),'### 复测题 · 简答\n3+3？','【作答 #1】\n思路：6','### 批改 · 正确')
  const sessions=new Map()
  for(const [id,events] of desktop?[['remote',remote]]:[['local',local],['remote',remote]]){
    sessions.set(id,{header:{id,cwd:root},seq:events.length,readEvents:async()=>events})
  }
  const ws={path:root,id:'w',sessionIds:[...sessions.keys()]}
  const workspaceRegistry={get:()=>ws,list:()=>[ws],archivedSessionIds:[]}
  const make=()=>createSync({workspaceRegistry,get:k=>k==='sessions'?sessions:undefined},base)
  let host=make()
  const request=payload=>host.request({workspaceId:'w',workspacePath:root,...payload})
  const list=sessionId=>request({action:'list',sessionIds:[sessionId],diagnostics:true})
  const view=()=>request({action:'view',directory,sessionId:'remote'})
  // Use genuine serialized sources but copy only the v1 rows. An older
  // publisher cannot see a newer writer's receipts or drain deferred grades.
  function importV1(...snapshots){
    withBook(root,b=>{for(const snap of snapshots)b.publish(snap)},other)
    const course=withBook(root,b=>b.byPath(directory),base)
    const file=workspaceKey(root)+'.sqlite'
    const db=new DatabaseSync(path.join(base,file))
    try{
      db.prepare('ATTACH DATABASE ? AS old').run(path.join(other,file))
      if(!course)db.exec('INSERT INTO main.course SELECT * FROM old.course; INSERT INTO main.alias SELECT * FROM old.alias')
      db.prepare('INSERT INTO main.source SELECT id,coalesce(?,course),channel,revision,updated,hash,body FROM old.source ORDER BY rowid')
        .run(course??null)
    }finally{db.close()}
  }
  return {key,local,remote,importV1,list,view,restart:()=>{host=make()}}
}

for(const restart of [false,true])test('a v1 desktop supplies the original without republishing in the plugin'+(restart?' after restart':''),async t=>{
  const f=fixture(t,true)
  assert.deepEqual((await f.list('remote')).failures,[])
  assert.deepEqual((await f.view()).reviews,{})
  f.importV1({source:digest('desktop/local'),channel:'desktop',directory,title:'数学',revision:104,updated:104,
    rows:[],attempts:[{id:f.key,time:104,question:'2+3？',topic:'运算',grade:'incorrect',answer:'4'}],mastery:[]})
  if(restart)f.restart()
  assert.deepEqual((await f.list('remote')).failures,[])
  const linked=await f.view()
  assert.deepEqual(linked.reviews,{[f.key]:pass})
  assert.equal(linked.attempts.length,1)
  assert.deepEqual(linked.attempts[0].review,pass)
})

test('a v1 retest cannot silently pass a replacement exercise with the same session and sequence',async t=>{
  const f=fixture(t)
  f.importV1(lessonProjection('remote',f.remote),lessonProjection('local',f.local))
  assert.deepEqual((await f.list('local')).failures,[])
  f.local[1].data.message.content='### 随堂题 · 简答\n8×7？'
  const edit=await f.list('local')
  assert.ok(edit.failures.every(e=>e.id==='local' && !e.retryable))
  f.restart()
  assert.deepEqual((await f.list('remote')).failures,[])
  const result=await f.view()
  assert.equal(result.attempts.length,1)
  const [attempt]=result.attempts
  assert.equal(attempt.id,f.key)
  if(attempt.question==='2+3？')assert.equal(edit.failures.length,1)
  else{
    assert.equal(attempt.question,'8×7？')
    assert.equal(attempt.review,undefined)
    assert.deepEqual(result.reviews,{})
  }
})

test('an unrelated shared journal blocks an uncertain rewrite only until its original is verified',async t=>{
  const f=fixture(t)
  const other=lessonProjection('other',f.local)
  f.remote[0].data.content=start(sharedQuestion(other.attempts[0].id))
  f.importV1(lessonProjection('remote',f.remote),lessonProjection('local',f.local),other)
  await f.list('local')
  f.local[1].data.message.content='### 随堂题 · 简答\n8×7？'
  assert.equal((await f.list('local')).failures.length,1)
  assert.deepEqual((await f.list('remote')).failures.map(item=>item.id),['local'])
  assert.deepEqual((await f.list('local')).failures,[])
  const result=await f.view()
  assert.deepEqual(result.reviews,{[other.attempts[0].id]:pass})
  const original=result.attempts.find(q=>q.id===f.key)
  assert.equal(original.question,'8×7？')
  assert.equal(original.review,undefined)
})

test('an ungraded v1 shared session does not block editing an unrelated question',async t=>{
  const f=fixture(t)
  f.remote[3].data.message.content='稍后再批改。'
  f.importV1(lessonProjection('remote',f.remote),lessonProjection('local',f.local))
  await f.list('local')
  f.local[1].data.message.content='### 随堂题 · 简答\n8×7？'
  assert.deepEqual((await f.list('local')).failures,[])
  assert.equal((await f.view()).attempts[0].question,'8×7？')
})

// The pending verdict is already attested. An older host can insert the
// original between reads without knowing how to drain that pending entry.
for(const remove of [false,true])test('a queued pass protects an original supplied by a v1 writer from a later '+(remove?'deletion':'replacement'),async t=>{
  const f=fixture(t)
  assert.deepEqual((await f.list('remote')).failures,[])
  f.importV1(lessonProjection('local',f.local))
  f.restart()
  f.local[1].data.message.content=remove?'继续学习。':'### 随堂题 · 简答\n8×7？'
  f.local.push({type:'user/message',seq:4,time:105,data:{source:{kind:'user'},content:'继续学习'}})
  const edit=await f.list('local')
  assert.equal(edit.failures.length,1)
  assert.equal(edit.failures[0].id,'local')
  f.restart()
  assert.deepEqual((await f.list('remote')).failures,[])
  const result=await f.view()
  assert.equal(result.attempts.length,1)
  assert.equal(result.attempts[0].question,'2+3？')
  assert.deepEqual(result.attempts[0].review,pass)
})

// The learner may first reopen a pre-v3 session after the lesson changed.
// A larger native offset does not establish the same question identity.
for(const projection of [undefined,2])test('a v'+(projection??1)+' source cannot transfer a shared pass to its first longer v3 rewrite',async t=>{
  const f=fixture(t)
  f.importV1({...lessonProjection('local',f.local),projection})
  assert.deepEqual((await f.list('remote')).failures,[])
  assert.deepEqual((await f.view()).reviews,{[f.key]:pass})
  f.local[1].data.message.content='### 随堂题 · 简答\n8×7？'
  f.local.push({type:'user/message',seq:4,time:105,data:{source:{kind:'user'},content:'继续学习'}})
  const edit=await f.list('local')
  assert.equal(edit.failures.length,1)
  assert.equal(edit.failures[0].id,'local')
  const result=await f.view()
  assert.equal(result.attempts[0].question,'2+3？')
  assert.deepEqual(result.attempts[0].review,pass)
})
