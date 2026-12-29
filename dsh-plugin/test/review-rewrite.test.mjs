import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createSync} from '../sync/host.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'

import {act} from 'react'
import {createHash} from 'node:crypto'
import {fixture as studio} from './studio-fixture.mjs'
import {messages,project,resultLabel} from '../src/lesson.js'
import {withSharedPasses,matchesGrades} from '../src/classroom-projection.js'
import {sharedQuestion} from '../src/sync.js'

// The studio fixture opens 甲. Rewriting its verdict must leave the
// course identity unchanged. Changing the directory detaches the lesson.
const directory='DSHLearn/甲'
const start='/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题："运算"'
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
  const view=(sessionId='local',version,api=host,includeGradeCards)=>api.request({action:'view',sessionId,version,includeGradeCards,
    workspaceId:'w',workspacePath:root,directory})
  const book=fn=>withBook(root,fn,base)
  const history=()=>book(b=>b.view(b.byPath(directory)))
  const sql=callback=>{
    const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
    try{return callback(db)}finally{db.close()}
  }
  return {local,remote,view,book,history,sql,make,host,sessions}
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

// Settle the worker-backed browser digest inside React act's microtask
// queue. The pure projection case below also checks native Web Crypto.
const browserHash={TextEncoder,crypto:{subtle:{async digest(algorithm,bytes){
  assert.equal(algorithm,'SHA-256')
  return createHash('sha256').update(bytes).digest()
}}}}
const shown=(local,view)=>withSharedPasses(project(messages(local.map(event=>({event}))).rows),view.passed,view.reopened)
const replace=(sql,outcome='incorrect')=>sql(db=>db.prepare('UPDATE review SET value=? WHERE question=?')
  .run(JSON.stringify({time:107,outcome,answer:'旧版原位订正'}),key))
const ownerPass=local=>local.push(user(4,'【复测 #1】'),...retry())

for(const hash of [true,false])test('shipped client reopens and retests a corrected pass, Web Crypto '+hash,async t=>{
  const {local,view,history,sql,host,sessions}=fixture(t)
  ownerPass(local)
  let poll,offline=false
  const requests=[]
  const app=await studio(t,{connection:{isLoopback:true,rpc:{async call(api,method,payload){
    assert.equal(payload.action,'view')
    if(offline)throw Error('offline')
    requests.push(payload)
    return {ok:true,value:{...await view('local',payload.version,undefined,payload.includeGradeCards),title:'甲'}}
  }}},timers:{...(hash && browserHash),
    setInterval(fn,ms){if(ms===9000)poll=fn;return fn},
    clearInterval(fn){if(poll===fn)poll=undefined},
  }})
  const journal=app.bindings.get('甲').eventSource
  const render=()=>act(async()=>journal.publish({entries:structuredClone(local.map(event=>({event})))}))
  const grade=()=>app.shadow.querySelector('.record [data-grade]')?.textContent
  const refresh=()=>act(async()=>poll())
  await render()
  assert.equal(grade(),'复测通过')
  replace(sql)
  await refresh()
  assert.ok(requests.at(-1).version)
  assert.equal(requests.at(-1).includeGradeCards,hash?undefined:true)
  assert.equal(grade(),'待复测')
  offline=true
  await refresh()
  assert.equal(grade(),'待复测')
  offline=false
  await refresh()
  assert.equal(grade(),'待复测')
  assert.equal(app.prompts.length,0)
  const review=[...app.shadow.querySelectorAll('nav button')].find(b=>b.textContent==='错题复测1')
  assert.ok(review)
  await act(async()=>review.click())
  assert.equal(app.shadow.querySelectorAll('main .record').length,1)
  const button=app.shadow.querySelector('main article button.primary')
  assert.ok(button && !button.disabled)
  app.pause('甲','prompt').resolve({ok:true,value:{accepted:true}})
  await act(async()=>button.click())
  assert.equal(app.prompts.length,1)
  const prompt=app.prompts[0].content[0].text
  assert.equal(prompt,sharedQuestion(key))
  const ask=async text=>{
    const next=await host.before({agent:{session:sessions.get('local')},signal:new AbortController().signal},
      async()=>({kind:'accept',messages:[user(8,text).data]}))
    return next.messages[1]?.content[0].text
  }
  const regular=await ask('我下一题练什么？')
  assert.match(regular,/待复测.*2\+3/u)
  assert.doesNotMatch(regular,/复测通过|independent|思路：6|旧版原位订正/u)
  const context=await ask(prompt)
  assert.match(context,/本轮选中复测题.*2\+3/u)
  assert.doesNotMatch(context,/思路：|旧版原位订正|3\+3/u)
  local.push(user(8,prompt),teacher(9,'### 复测题 · 简答\n4+5？'),user(10,'【作答 #9】\n思路：9'),teacher(11,'### 批改 · 正确'))
  await render()
  assert.equal(grade(),'复测通过')
  assert.deepEqual(history().reviews[key],{time:111,outcome:'independent',answer:'思路：9'})
})

test('only an explicit matching correction changes replay, preserving raw questions, grades, drafts and the v1 fallback',async t=>{
  const {local,view,sql,history,make}=fixture(t)
  ownerPass(local)
  const initial=await view()
  const before=sql(db=>db.prepare('SELECT body FROM source').get().body)
  replace(sql)
  const correction=await view('local',initial.version,make())
  const rows=messages(local.map(event=>({event}))).rows
  const untouched=project(rows)
  const visible=withSharedPasses(untouched,correction.passed,correction.reopened)
  assert.deepEqual(visible.missed.map(q=>q.id),[1])
  assert.equal(visible.transcript.find(r=>r.id===1).question,visible.questions[0])
  assert.equal(visible.questions[1].status,'正确')
  assert.equal(resultLabel(untouched.questions[0]),'复测通过')
  assert.equal(withSharedPasses(untouched,[]),untouched)
  assert.equal(withSharedPasses(untouched,[],[]),untouched)
  assert.equal(withSharedPasses(untouched),untouched)
  assert.ok(await matchesGrades(untouched,correction))
  assert.equal(await matchesGrades({...untouched,questions:[{...untouched.questions[0],stem:'换了原题'}]},correction),false)
  assert.equal(sql(db=>db.prepare('SELECT body FROM source').get().body),before)
  local[1]=teacher(1,'### 随堂题 · 简答\n2+4？')
  const conflict=await view()
  assert.ok(conflict.sourceUnconfirmed)
  assert.equal(conflict.reopened,undefined)
  local[1]=question()[1]
  replace(sql,'independent')
  assert.equal(resultLabel(shown(local,await view()).questions[0]),'复测通过')
  sql(db=>db.exec('DELETE FROM review'))
  assert.equal(resultLabel(shown(local,await view()).questions[0]),'复测通过')
  assert.equal(history().attempts[0].review.outcome,'independent')
})

test('a damaged clock retracts only the affected owner pass until repaired',async t=>{
  const {local,view,sql}=fixture(t)
  ownerPass(local)
  await view()
  const set=time=>sql(db=>db.prepare('UPDATE review SET time=?').run(time))
  set(108)
  const broken=await view()
  assert.equal(resultLabel(shown(local,broken).questions[0]),'待复测')
  set(107)
  assert.equal(resultLabel(shown(local,await view()).questions[0]),'复测通过')
})

for(const hash of [true,false])test('an earlier positive cannot follow a same-sequence replacement, Web Crypto '+hash,async t=>{
  const {local,view}=fixture(t)
  await view()
  await view('remote')
  const app=await studio(t,{timers:hash?browserHash:{},connection:{isLoopback:true,rpc:{async call(api,method,payload){
    return {ok:true,value:{...await view('local',payload.version,undefined,payload.includeGradeCards),title:'甲'}}
  }}}})
  const journal=app.bindings.get('甲').eventSource
  const publish=events=>act(async()=>journal.publish({entries:structuredClone(events.map(event=>({event})))}))
  const grade=()=>app.shadow.querySelector('.record [data-grade]')?.textContent
  await publish(local)
  assert.equal(grade(),'复测通过')
  const rewritten=structuredClone(local)
  rewritten[1]=teacher(1,'### 随堂题 · 简答\n2+4？')
  await publish(rewritten)
  assert.match(app.shadow.querySelector('.record .prose').textContent,/2\+4/u)
  assert.equal(grade(),'待复测')
})

test('a reopened root restores one review entry without changing old grades or an active draft card',async t=>{
  const {local,view,sql}=fixture(t)
  ownerPass(local)
  local[7]=grade(false)
  local.push(user(8,'【复测 #1】'),teacher(9,'### 复测题 · 简答\n4+5？'),user(10,'【作答 #9】\n思路：9'),
    {...teacher(11,'### 批改 · 正确'),time:107},user(12,'下一题'),teacher(13,'### 随堂题 · 简答\n5+5？'))
  await view()
  replace(sql)
  const current=await view()
  const raw=project(messages(local.map(event=>({event}))).rows)
  const shown=withSharedPasses(raw,current.passed,current.reopened)
  assert.deepEqual(shown.questions.map(resultLabel),['待复测','待复测','正确','待回答'])
  assert.deepEqual(shown.missed.map(q=>q.id),[1])
  assert.equal(shown.pending,raw.pending)
  assert.equal(shown.pending.id,13)
  assert.equal(shown.questions[2],raw.questions[2])
  assert.deepEqual(raw.questions.map(resultLabel),['复测通过','复测通过','正确','待回答'])
})


test('the exact match fallback returns only reviewed exercises to their confirmed session',async t=>{
  const {local,view,book}=fixture(t)
  local.push(user(4,'另一题'),teacher(5,'### 随堂题 · 简答\n无关内容'),user(6,'【作答 #5】\n思路：保留作答'))
  const {id}=await view()
  book(b=>b.review(id,key,{time:110,outcome:'independent'}))
  const direct=await view('local',undefined,undefined,true)
  assert.deepEqual(direct.gradeCards,[[1,'2+3？',[],false,false]])
  assert.deepEqual(await view('local',direct.version,undefined,true),{unchanged:true})
  assert.equal((await view()).gradeCards,undefined)
  assert.equal((await view('local',undefined,undefined,'true')).gradeCards,undefined)
  assert.equal((await view(null,undefined,undefined,true)).gradeCards,undefined)
  assert.equal((await view('remote',undefined,undefined,true)).gradeCards,undefined)
  local[1]=teacher(1,'### 随堂题 · 简答\n完全不同的题')
  const conflict=await view('local',undefined,undefined,true)
  assert.equal(conflict.sourceUnconfirmed,true)
  assert.equal(conflict.gradeCards,undefined)
})

test('the owner stamp binds skipped, ungraded, single and multiple choice attempts exactly as published',async t=>{
  for(const [card,answer,grade,multiple] of [
    ['简答\n2+3？','【跳过 #1】','skipped',false],
    ['简答\n2+3？','【作答 #1】\n思路：4','ungraded',false],
    ['单选\n2+3？\nA. 4\nB. 5','【我还不会 #1】','unknown',false],
    ['多选\n哪些为真？\nA. 2+3=5\nB. 1+4=5','【作答 #1】\n选择：B','ungraded',true],
  ]){
    const {local,view,book,history}=fixture(t)
    local.splice(1,3,teacher(1,'### 随堂题 · '+card),user(2,answer))
    const {id}=await view()
    assert.equal(history().attempts[0].grade,grade)
    book(b=>b.review(id,key,{time:110,outcome:'independent'}))
    const value=await view('local',undefined,undefined,true)
    const state=project(messages(local.map(event=>({event}))).rows)
    assert.equal(value.gradeCards[0][3],multiple)
    assert.equal(state.questions[0].multiple,multiple)
    assert.ok(await matchesGrades(state,value))
    assert.equal(await matchesGrades({...state,questions:[{...state.questions[0],answer:undefined}]},value),false)
  }
})
