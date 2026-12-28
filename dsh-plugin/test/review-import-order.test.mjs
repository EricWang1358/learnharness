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
const start=(topic,course='数学')=>'/learnharness 续学\n课程名："'+course+'"\n课程目录："DSHLearn/'+course+'"\n本次主题：'+JSON.stringify(topic)
const journal=(time,...rows)=>rows.map((content,seq)=>seq%2 ?
  {type:'assistant/message',seq,time:time+seq,data:{message:{content}}} :
  {type:'user/message',seq,time:time+seq,data:{source:{kind:'user'},content}})
const local=journal(101,start('运算'),'### 随堂题 · 简答\n2+3？','【作答 #1】\n思路：4','### 批改 · 需复习')
const key=lessonProjection('local',local).attempts[0].id
const pass={time:204,answer:'思路：6',outcome:'independent'}

function fixture(t,{course='数学',question=key}={}){
  const parent=fs.realpathSync.native(os.tmpdir())
  const home=fs.mkdtempSync(path.join(parent,'lh-review-order-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),parent)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(home,'workspace'),base=path.join(home,'private')
  fs.mkdirSync(root)
  const remote=journal(201,start(sharedQuestion(question),course),'### 复测题 · 简答\n3+3？','【作答 #1】\n思路：6','### 批改 · 正确')
  const sessions=new Map()
  for(const [id,events] of [['local',local],['remote',remote]]){
    sessions.set(id,{header:{id,cwd:root},seq:events.length,readEvents:async()=>events})
  }
  const ws={path:root,id:'w',sessionIds:[...sessions.keys()]}
  const workspaceRegistry={get:()=>ws,list:()=>[ws],archivedSessionIds:[]}
  const make=()=>createSync({workspaceRegistry,get:k=>k==='sessions'?sessions:undefined},base)
  let api=make()
  const request=payload=>api.request({workspaceId:'w',workspacePath:root,...payload})
  const list=async(...sessionIds)=>{
    const result=await request({action:'list',sessionIds,verifyNotes:true,diagnostics:true})
    assert.deepEqual(result.failures,[])
    assert.deepEqual(result.retryIds,[])
  }
  const view=version=>request({action:'view',sessionId:'local',directory,version})
  const book=fn=>withBook(root,fn,base)
  const history=(dir=directory)=>book(b=>b.view(b.byPath(dir)))
  const sql=fn=>{
    const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
    try{return fn(db)}finally{db.close()}
  }
  // Reproduce the v1 rows after a successful but out-of-order catalog scan.
  // Projection 3 included reviews in the hash, never in the body. Do not
  // publish through the new writer or assume any optional tables exist.
  function legacy(){
    book(()=>{})
    const id=digest('course')
    sql(db=>{
      db.prepare('INSERT INTO course VALUES(?,?,?,?)').run(id,directory,'数学','teach')
      db.prepare('INSERT INTO alias VALUES(?,?)').run(process.platform==='win32'?directory.toLowerCase():directory,id)
      for(const [name,events] of [['remote',remote],['local',local]]){
        const {source,rows,attempts,mastery,updated,revision,reviews}=lessonProjection(name,events)
        const body=JSON.stringify({rows,attempts,mastery,projection:3})
        const hash=digest(JSON.stringify([directory,'数学','teach',body,reviews]))
        db.prepare('INSERT INTO source VALUES(?,?,?,?,?,?,?)').run(source,id,'plugin',revision,updated,hash,body)
      }
    })
    return id
  }
  return {list,view,history,book,remote,legacy,sql,database:()=>new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite')),restart:()=>{api=make()}}
}

test('catalog order cannot erase a shared pass or duplicate its original exercise',async t=>{
  const {list,view,history,restart}=fixture(t)
  await list('remote','local')
  const first=await view()
  assert.deepEqual(first.passed,[1])
  const saved=history()
  assert.deepEqual(saved.reviews,{[key]:pass})
  assert.equal(saved.attempts.length,1)
  assert.equal(saved.attempts[0].grade,'incorrect')
  assert.deepEqual(saved.attempts[0].review,pass)
  restart()
  await list('local','remote')
  assert.deepEqual(await view(first.version),{unchanged:true})
  assert.deepEqual(history(),saved)
})

test('a pass survives a host restart between pages without reopening the retest',async t=>{
  const {list,view,history,restart}=fixture(t)
  await list('remote')
  assert.deepEqual(history().reviews,{})
  restart()
  await list('local')
  assert.deepEqual(history().reviews,{[key]:pass})
  assert.deepEqual((await view()).passed,[1])
})

test('a desktop publication can supply the missing exercise after restart',async t=>{
  const question=digest('desktop-exercise')
  const {list,history,book,restart}=fixture(t,{question})
  await list('remote')
  restart()
  const attempt={id:question,time:104,question:'2+3？',topic:'运算',grade:'incorrect',answer:'4'}
  book(b=>b.publish({source:digest('desktop/local'),channel:'desktop',directory,title:'数学',revision:104,updated:104,
    rows:[],attempts:[attempt],mastery:[]}))
  assert.deepEqual(history().reviews,{[question]:pass})
  assert.deepEqual(history().attempts,[{...attempt,channel:'desktop',review:pass}])
})

test('replaying an identical v1 source repairs its missing verdict and refreshes the course once',async t=>{
  const {legacy,history,list,view,restart}=fixture(t)
  const id=legacy()
  const old=history()
  assert.deepEqual(old.reviews,{})
  await list('remote')
  const fixed=await view(old.version)
  assert.deepEqual(fixed.passed,[1])
  assert.equal(fixed.id,id)
  assert.notEqual(fixed.version,old.version)
  assert.deepEqual(history().reviews,{[key]:pass})
  assert.deepEqual(history().rows,old.rows)
  restart()
  await list('remote')
  assert.deepEqual(await view(fixed.version),{unchanged:true})
})

for(const [name,grade,expected] of [
  ['corrected','### 批改 · 需复习',{[key]:{...pass,outcome:'incorrect'}}],
  ['withdrawn','稍后再批改。',{}],
])test('only the latest verdict follows a '+name+' retest when the original arrives later',async t=>{
  const {remote,list,history,view,restart}=fixture(t)
  await list('remote')
  remote[3].data.message.content=grade
  await list('remote')
  restart()
  await list('local')
  assert.deepEqual(history().reviews,expected)
  assert.deepEqual((await view()).passed,[])
})

test('replaying a missed v1 pass respects a newer desktop verdict',async t=>{
  const {legacy,book,list,history,view}=fixture(t)
  const id=legacy()
  const newer={time:307,outcome:'assisted',answer:'桌面复测'}
  book(b=>b.review(id,key,newer,null))
  await list('remote','local')
  assert.deepEqual(history().reviews,{[key]:newer})
  assert.deepEqual((await view()).passed,[])
})

test('the same question key cannot link a deferred retest to another course',async t=>{
  const {list,restart,history,view}=fixture(t,{course:'几何'})
  await list('remote')
  restart()
  await list('local')
  assert.deepEqual(history('DSHLearn/几何').reviews,{})
  assert.deepEqual(history().reviews,{})
  assert.deepEqual((await view()).passed,[])
})

test('a batch rollback leaves both the queued verdict and the original publication retryable',async t=>{
  const {list,book,history}=fixture(t)
  await list('remote')
  const before=history()
  const source=lessonProjection('local',local)
  assert.throws(()=>book(b=>b.batchPlugins(tx=>{
    assert.ok(tx.publishPlugin(source).hash)
    assert.deepEqual(b.reviews(before.id),{[key]:pass})
    throw Error('batch aborted')
  })),/batch aborted/)
  assert.deepEqual(history(),before)
  await list('local')
  assert.deepEqual(history().reviews,{[key]:pass})
})

test('a deferred pass has the same ownership and withdrawal rules as a live one',async t=>{
  const {list,remote,history,restart}=fixture(t)
  await list('remote','local')
  restart()
  await list('remote')
  assert.deepEqual(history().reviews,{[key]:pass})
  remote[3].data.message.content='稍后再批改。'
  await list('remote')
  assert.deepEqual(history().reviews,{})
  assert.equal(history().attempts[0].review,undefined)
})

test('a single source may have several attempts on different pending questions',t=>{
  const {book,history}=fixture(t)
  const a=digest('one'),b=digest('two')
  const publish=(name,attempts,reviews)=>book(lib=>lib.publish({source:digest(name),channel:'desktop',
    directory,title:'数学',revision:10,updated:10,rows:[],attempts,mastery:[],reviews}))
  const first={time:202,outcome:'incorrect',answer:'3'}
  const second={time:203,outcome:'assisted',answer:'4'}
  publish('shared',[],[{id:a,review:first},{id:b,review:second},{id:a,review:pass}])
  assert.deepEqual(history().reviews,{})
  publish('first',[{id:a,time:3,question:'2+3？',grade:'incorrect'}])
  assert.deepEqual(history().reviews,{[a]:pass})
  publish('next',[{id:b,time:4,question:'2+2？',grade:'incorrect'}])
  assert.deepEqual(history().reviews,{[a]:pass,[b]:second})
})

test('unresolved targets never force idle list or book requests to acquire a write lock',async t=>{
  const {list,history,book,database}=fixture(t,{question:digest('absent')})
  await list('remote','local')
  const saved=history()
  const snap=lessonProjection('local',local)
  const db=database()
  db.exec('BEGIN IMMEDIATE')
  try{
    await list('remote','local')
    assert.ok(book(b=>b.publishPlugin(snap).hash))
    assert.deepEqual(history(),saved)
  }finally{db.close()}
})

test('a higher invisible v1 offset does not block a proven identical backfill or move backwards',async t=>{
  const {legacy,sql,history,book,remote}=fixture(t)
  legacy()
  const {source}=lessonProjection('remote',remote)
  sql(db=>db.prepare('UPDATE source SET revision=revision+2 WHERE id=?').run(source))
  // The historical verdict is provable, but a truncated session does not
  // become a valid comparison point for a later same-offset rewrite.
  assert.equal(book(b=>b.publishPlugin(lessonProjection('remote',remote))).hash,undefined)
  assert.deepEqual(history().reviews,{[key]:pass})
  assert.equal(sql(db=>db.prepare('SELECT revision FROM source WHERE id=?').get(source).revision),remote.length+2)
})
