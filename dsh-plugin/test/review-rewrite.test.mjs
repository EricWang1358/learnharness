import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createSync} from '../sync/host.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'

const directory='DSHLearn/数学'
const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："运算"'
const user=(seq,content)=>({type:'user/message',seq,time:100+seq,data:{source:{kind:'user'},content}})
const teacher=(seq,text)=>({type:'assistant/message',seq,time:100+seq,data:{message:{content:text}}})
const grade=pass=>teacher(7,'### 批改 · '+(pass?'正确':'需复习'))
const question=()=>[user(0,start),teacher(1,'### 随堂题 · 简答\n2+3？'),user(2,'【作答 #1】\n思路：4'),teacher(3,'### 批改 · 需复习')]
const retry=()=>[teacher(5,'### 复测题 · 简答\n3+3？'),user(6,'【作答 #5】\n思路：6'),grade(true)]
const key=lessonProjection('local',question()).attempts[0].id
const pass={time:107,outcome:'independent',answer:'思路：6'}

function fixture(t) {
  const parent=fs.realpathSync.native(os.tmpdir()),home=fs.mkdtempSync(path.join(parent,'lh-review-rewrite-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),parent)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(home,'workspace'),base=path.join(home,'library')
  fs.mkdirSync(root)
  const local=question(),remote=[user(0,start),user(4,'【跨端复测 #'+key+'】'),...retry()]
  const sessions=new Map()
  for(const [id,events] of [['local',local],['remote',remote]]){
    sessions.set(id,{header:{id,cwd:root},get seq(){return events.length},readEvents:async()=>events})
  }
  const ws={path:root,id:'w',sessionIds:[...sessions.keys()]}
  const workspaceRegistry={get:()=>ws,list:()=>[ws],archivedSessionIds:[]}
  const make=()=>createSync({workspaceRegistry,get:k=>k==='sessions'?sessions:undefined},base)
  const host=make()
  const view=(sessionId='local',version,api=host)=>api.request({action:'view',sessionId,version,
    workspaceId:'w',workspacePath:root,directory})
  const book=fn=>withBook(root,fn,base)
  const history=()=>book(b=>b.view(b.byPath(directory)))
  const sql=callback=>{
    const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
    try{return callback(db)}finally{db.close()}
  }
  return {local,remote,view,book,history,sql,make}
}

test('same-offset edits withdraw only the pass issued by this journal, and restoration works in either direction',async t=>{
  const {local,view,history,sql}=fixture(t)
  local.push(user(4,'【复测 #1】'),...retry())
  const first=await view()
  assert.deepEqual(first.passed,[1])
  assert.deepEqual(history().reviews[key],pass)
  local[7]=grade(false)
  const corrected=await view('local',first.version)
  assert.deepEqual(corrected.passed,[])
  assert.equal(history().attempts[0].review,undefined)
  assert.deepEqual(history().reviews,{})
  assert.deepEqual(await view('local',corrected.version),{unchanged:true})
  const proof=sql(db=>db.prepare("SELECT value FROM review_proof WHERE state='retired'").get())
  assert.deepEqual(JSON.parse(proof.value),pass)
  local[7]=grade(true)
  assert.deepEqual((await view()).passed,[1])
  local[7]=grade(false)
  local.push(teacher(8,'继续练习。'))
  assert.deepEqual((await view()).passed,[])
  assert.equal(history().attempts[0].review,undefined)
  assert.equal(sql(db=>db.prepare('PRAGMA user_version').get().user_version),1)
})

test('a corrected shared retest rolls back with its proof, then replaces the obsolete success',async t=>{
  const {remote,view,history,sql}=fixture(t)
  await view()
  await view('remote')
  const old=history()
  assert.deepEqual(old.reviews[key],pass)
  remote[4]=grade(false)
  sql(db=>db.exec("CREATE TRIGGER fail_replace BEFORE INSERT ON review BEGIN SELECT RAISE(ABORT,'test failure'); END"))
  await assert.rejects(view('remote'),/test failure/)
  assert.deepEqual(history(),old)
  sql(db=>db.exec('DROP TRIGGER fail_replace'))
  await view('remote')
  assert.deepEqual(history().reviews[key],{...pass,outcome:'incorrect'})
  assert.deepEqual((await view()).passed,[])
  remote[4]=grade(true)
  await view('remote')
  assert.deepEqual((await view()).passed,[1])
})

test('an unrelated desktop pass survives an identical plugin claim or a later withdrawal',async t=>{
  for(const first of [true,false]){
    const {local,view,book,history}=fixture(t)
    const {id}=await view()
    const external=first?pass:{...pass,time:300,answer:'桌面复测'}
    const publish=()=>book(b=>b.review(id,key,external))
    if(first)publish()
    local.push(user(4,'【复测 #1】'),...retry())
    await view()
    if(!first)publish()
    local[7]=grade(false)
    assert.deepEqual((await view()).passed,[1])
    assert.deepEqual(history().reviews[key],external)
  }
})

test('a superseded desktop result is restored when its only local pass is rewritten',async t=>{
  const {local,view,book,history}=fixture(t)
  const {id}=await view()
  const earlier={time:105,outcome:'assisted',answer:'还需要提示'}
  book(b=>b.review(id,key,earlier))
  local.push(user(4,'【复测 #1】'),...retry())
  await view()
  assert.deepEqual(history().reviews[key],pass)
  local[7]=grade(false)
  await view()
  assert.deepEqual(history().reviews[key],earlier)
})

test('an independent shared pass can take over and later be corrected by its own journal',async t=>{
  const {local,remote,view,history}=fixture(t)
  local.push(user(4,'【复测 #1】'),...retry())
  await view()
  remote[4].time=200
  await view('remote')
  local[7]=grade(false)
  await view()
  assert.deepEqual(history().reviews[key],{...pass,time:200})
  remote[4]=grade(false)
  await view('remote')
  assert.deepEqual(history().reviews[key],{...pass,outcome:'incorrect'})
})

test('an unchanged visible snapshot advances the persisted offset and protects against truncation after restart',async t=>{
  const {local,view,history,sql,make}=fixture(t)
  const {version}=await view()
  const first=history()
  local.push({type:'turn/end',seq:4,data:{}},{type:'turn/start',seq:5,data:{turn:5}})
  assert.deepEqual(await view('local',version),{unchanged:true})
  assert.equal(sql(db=>db.prepare('SELECT revision FROM source').get().revision),6)
  local.pop()
  local[3]=teacher(3,'### 批改 · 正确')
  const response=await view('local',version,make())
  assert.ok(response.sourceUnconfirmed && !response.unchanged)
  assert.deepEqual(history(),first)
})
