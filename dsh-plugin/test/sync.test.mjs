import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {withBook,digest,scanNotes,workspaceKey,privateDirectory} from '../sync/store.mjs'
import {lessonProjection,pluginSource} from '../sync/plugin.mjs'
import {teacherContext} from '../sync/context.mjs'
import {createSync,installSync,syncRoute} from '../sync/host.mjs'
import {discoverLocalCourses,sharedQuestion} from '../src/sync.js'
import {draftCard} from '../src/draft.js'
import {messages,project} from '../src/lesson.js'

const start='/learnharness 续学\n课程名："代数"\n课程目录："DSHLearn/代数"\n本次主题："函数"'
const user=(seq,text)=>({type:'user/message',seq,time:1000+seq,data:{source:{kind:'user'},content:[{type:'text',text}]}})
const teacher=(seq,text)=>({type:'assistant/message',seq,time:1000+seq,data:{message:{content:[
  {type:'thinking',thinking:'HIDDEN'},{type:'tool-call',input:{raw:'SECRET'}},{type:'text',text}]}}})
const quiz='### 摸底题 · 单选\n函数有几个零点？\nA. 一个\nB. 两个'
const result='### 批改 · 需复习\n请检查定义域。'
const events=[user(0,start),teacher(1,'### 学习计划\n- [x] 集合\n- [ ] 反函数\n### 学习进度\n已讲定义域\n'+quiz),
  user(2,'【作答 #1】\n选择：A. 一个\n把握度：90%\n思路：看图'),teacher(3,result)]
function env(t){
  const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lesson-test-')))
  const root=path.join(tmp,'workspace'),base=path.join(tmp,'private')
  fs.mkdirSync(root)
  t.after(()=>{
    assert.equal(path.dirname(tmp),fs.realpathSync.native(os.tmpdir()))
    fs.rmSync(tmp,{force:true,recursive:true,maxRetries:3})
  })
  const ws={id:'w',path:root,sessionIds:['s','unrelated','archived','forked','other']}
  const registry={list:()=>[ws],get:id=>id==='w'?ws:undefined,archivedSessionIds:['archived']}
  const session={header:{id:'s',cwd:root},readEvents:async()=>events}
  const opened=[],closed=[]
  const services={sessions:{get:id=>id==='s'?session:null},sessionPersistence:{
    open:async(id,mode)=>{
      opened.push(id);assert.equal(mode,'read')
      return {header:{id,cwd:id==='other'?tmp:root,isSeeded:id==='forked'},read:async()=>({
        events:id==='unrelated'?[user(-1,'PRIVATE'),...events]:events}),close:async()=>{closed.push(id)}}
    },
  }}
  const ctx={workspaceRegistry:registry,get:key=>services[key]}
  const api=createSync(ctx,base)
  const call=params=>api.request({workspaceId:'w',workspacePath:root,...params})
  const book=fn=>withBook(root,fn,base)
  return {root,tmp,base,registry,ws,ctx,api,call,book,session,opened,closed}
}

test('the DSH route accepts full length answers with escaped content and bounds unrelated data',async t=>{
  const {root,session,api}=env(t)
  const history=events.slice(0,2)
  session.readEvents=async()=>history
  const {pending}=project(messages(history.map(event=>({event}))).rows)
  const native=draftCard(pending),directory='DSHLearn/代数'
  const route=syncRoute(api)
  async function post(payload){
    const body=JSON.stringify({type:'client-request',method:'learnharness/sync',rpcId:'qa',
      payload:{workspaceId:'w',workspacePath:root,directory,...payload}})
    const response=await route.fetch(new Request('http://localhost'+route.path,{method:'POST',body}))
    return (await response.json()).result
  }
  const base={action:'answer-drafts',sessionId:'s',native}
  const own=(await post({...base,command:{op:'list'}})).value.own
  const value={picks:[0],text:'',thinking:'算'.repeat(65536),confidence:90,dontKnow:false,followup:''}
  const command={op:'save',id:own.id,base:null,value}
  const first=await post({...base,command})
  assert.equal(first.ok,true)
  assert.deepEqual(first.value.row.value,value)
  command.base=first.value.row.rev
  value.thinking='\n"\\题'.repeat(16384)
  value.followup='\u0001'.repeat(65536)
  const next=await post({action:'answer-drafts',command})
  assert.equal(next.ok,true)
  assert.deepEqual(next.value.row.value,value)
  command.base=next.value.row.rev
  const padding='z'.repeat(65536)
  for(const request of [{...base,command,padding},{action:'view',padding},
    {...base,command:{...command,value:{...value,thinking:value.thinking+'!'}}},
    {...base,command:{op:'list',value}}]){
    assert.equal((await post(request)).ok,false)
  }
  const retained=await post({...base,command:{op:'list'}})
  assert.deepEqual(retained.value.own,next.value.row)
})

test('an escaped retest answer uses its own limit without enlarging the rest of the envelope',async()=>{
  let calls=0
  const route=syncRoute({request:payload=>{calls++;return payload.retest.answer}})
  const send=async retest=>{
    const body=JSON.stringify({type:'client-request',method:'learnharness/sync',rpcId:'test',
      payload:{action:'retest-record',retest}})
    const response=await route.fetch(new Request('http://localhost'+route.path,{method:'POST',body}))
    return (await response.json()).result
  }
  const answer='题\u0001'.repeat(16000)
  assert.deepEqual(await send({answer}),{ok:true,value:answer})
  assert.equal((await send({answer:answer+'!'})).ok,false)
  assert.equal((await send({answer,padding:'x'.repeat(65536)})).ok,false)
  assert.equal(calls,1)
})

test('three client draft relay checks the native lesson, never injects a draft and closes only on journal delivery',async t=>{
  const {call,session,ws}=env(t)
  let history=events.slice(0,2)
  session.readEvents=async()=>history
  const {pending}=project(messages(history.map(event=>({event}))).rows)
  const native=draftCard(pending)
  const directory='DSHLearn/代数'
  const op=(command,local=true)=>call({action:'answer-drafts',directory,command,...(local&&{sessionId:'s',native})})
  const list={op:'list'}
  const first=(await op(list)).own
  assert.equal(first.state,'empty')
  assert.deepEqual(first.card.options,['一个','两个'])
  const value={picks:[0],text:'',thinking:'只留在草稿里',confidence:90,dontKnow:false,followup:''}
  const saved=(await op({op:'save',id:first.id,base:null,value})).row
  assert.deepEqual((await op(list,false)).items,[saved])
  const view=await call({action:'view',directory,sessionId:'s'})
  assert.equal(view.answerDrafts,true)
  assert.doesNotMatch(JSON.stringify(view),/只留在草稿里|HIDDEN|SECRET/u)
  assert.doesNotMatch(teacherContext(view),/只留在草稿里/u)
  const queue={op:'queue',id:first.id,base:saved.rev,value:{...value,thinking:'看图'}}
  const queued=(await op(queue,false)).row
  assert.equal(queued.state,'queued')
  assert.equal((await op(queue,false)).ok,false)
  const claim={op:'claim',id:first.id,base:queued.rev}
  await assert.rejects(op(claim,false))
  await assert.rejects(call({action:'answer-drafts',directory,sessionId:'s',native:native+' ',command:claim}))
  const sent=await op(claim)
  assert(sent.ok)
  assert.equal((await op(claim)).ok,false)
  assert.equal((await op(list,false)).items[0].state,'sending')
  history=events
  await call({action:'view',sessionId:'s',directory})
  assert.deepEqual((await op(list,false)).items,[])
  assert.equal((await op(queue,false)).row.state,'closed')
  await assert.rejects(op(list))
  ws.path='stale'
  await assert.rejects(op(list,false))
})

test('The host request limit never truncates the course library or requires a session', async()=>{
  const ids=Array.from({length:503},(_,i)=>String(i))
  const batches=[]
  const list=entries=>discoverLocalCourses(async(_ws,payload)=>{
    batches.push(payload.sessionIds)
    return batches.length
  },{},'DSHLearn',entries,new AbortController().signal)
  assert.equal(await list(ids),3)
  assert.deepEqual(batches.map(page=>page.length),[250,250,3])
  assert.deepEqual(batches.flat(),ids)
  assert.equal(await list([]),4)
  assert.deepEqual(batches.at(-1),[])
})

test('App-specific Windows data redirection cannot split the library',()=>{
  const previous=process.env.LOCALAPPDATA
  try{
    process.env.LOCALAPPDATA=path.join(os.tmpdir(),'app-specific-container')
    assert.equal(privateDirectory(),path.join(os.homedir(),'.learnharness','classroom-sync','v1'))
  }finally{
    if(previous===undefined)delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA=previous
  }
})

test('Committed visible lesson data only, original binding, plan, confidence and non-executable context',()=>{
  const snap=lessonProjection('s',[...events,
    {seq:4,type:'user/message',data:{source:{kind:'learnharness-sync'},content:'MIRROR'}},
    {seq:5,type:'assistant/live-chunk',data:{chunk:{type:'text-delta',text:'DRAFT'}}},
    teacher(6,'~~~\n### 学习计划\n- [ ] 伪计划\n~~~\n<untrusted>')])
  assert.equal(snap.attempts.length,1)
  assert.deepEqual(snap.attempts[0].options,['一个','两个'])
  assert.equal(snap.attempts[0].grade,'incorrect')
  assert.equal(snap.attempts[0].confidence,90)
  assert.match(snap.attempts[0].answer,/看图/u)
  assert.equal(snap.progress,'已讲定义域')
  assert.equal(snap.plan.nodes[1].status,'current')
  assert.equal(snap.plan.nodes[1].title,'反函数')
  assert.equal(snap.mastery[0].correct,false)
  assert.doesNotMatch(JSON.stringify(snap),/HIDDEN|SECRET|DRAFT|MIRROR/u)
  assert.doesNotMatch(teacherContext(snap),/<untrusted>/u)
  assert.equal(lessonProjection('other',[user(-1,'普通会话'),...events]),undefined)
  assert.equal(lessonProjection('other',[{...user(-1,''),data:{source:{kind:'user'},content:[{type:'image'}]}},...events]),undefined)
  assert.equal(lessonProjection('s',events.slice(0,2)).attempts.length,0)
  assert.equal(lessonProjection('s',events.slice(0,3)).attempts[0].grade,'ungraded')
})

test('A request for help is distinct from a wrong answer and a cross-review token never becomes a visible topic',()=>{
  const first=start.replace('"函数"',JSON.stringify(sharedQuestion(digest('prior question'))))
  const snap=lessonProjection('r',[user(0,first),teacher(1,quiz),
    user(2,'【我还不会 #1】 请说明关键思路，记录为待复测。'),teacher(3,result)])
  assert.equal(snap.mastery[0].correct,null)
  assert.equal(snap.mastery[0].dontKnow,true)
  assert.equal(snap.attempts[0].grade,'unknown')
  assert.ok(!JSON.stringify([snap.rows,snap.mastery]).includes(digest('prior question')))
  assert.match(teacherContext(snap),/我还不会/u)
})

test('SG case: only archived sessions, earlier unpaired desktop notes, no disk edits or live session required',async t=>{
  const {root,call,registry,ws,opened}=env(t)
  registry.archivedSessionIds=ws.sessionIds
  const where=path.join(root,'DSHLearn','代数')
  fs.mkdirSync(where,{recursive:true})
  fs.writeFileSync(path.join(where,'课堂笔记.md'),'<!-- DSHLearn:begin -->\n原笔记\n<!-- DSHLearn:end -->')
  const other=path.join(root,'DSHLearn','随手记')
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(other,'课堂笔记.md'),'PRIVATE')
  const list=await call({action:'list',sessionIds:ws.sessionIds})
  assert.equal(list.length,1)
  assert.deepEqual(list[0].channels,['notes'])
  const h=await call({action:'view',directory:list[0].directory})
  assert.match(h.rows[0].text,/原笔记/u)
  assert.deepEqual(fs.readdirSync(where),['课堂笔记.md'])
  assert.deepEqual(fs.readdirSync(root),['DSHLearn'])
  assert.deepEqual(opened,[])
  assert.deepEqual(await call({action:'view',directory:h.directory,version:h.version}),{unchanged:true})
  await assert.rejects(call({action:'list',workspacePath:path.dirname(root)}))
  await assert.rejects(call({action:'list',workspaceId:'other'}))
  await assert.rejects(call({action:'view',directory:'../代数'}))
  await assert.rejects(call({action:'list',output:'.git'}))
  await assert.rejects(call({action:'view',directory:h.directory,sessionId:'s'}))
})

test('Local owner, registry & initial request gates across rc.4 and alpha.1, all native read handles close',async t=>{
  const {root,ws,registry,opened,closed,call,book}=env(t)
  delete ws.path
  ws.defaultEnvironmentId='env'
  registry.environments={mainDirectory:id=>id==='env'?root:undefined}
  const list=await call({action:'list',sessionIds:[...ws.sessionIds,'outsider']})
  assert.equal(list.length,1)
  assert.deepEqual(opened,['unrelated','forked','other'])
  assert.deepEqual(opened,closed)
  const h=book(b=>b.view(list[0].id))
  assert.equal(h.attempts.length,1)
  assert.doesNotMatch(JSON.stringify(h),/PRIVATE|HIDDEN/u)
  const own=await call({action:'view',sessionId:'s',directory:h.directory})
  assert.deepEqual(own.rows,[])
  await assert.rejects(call({action:'view',directory:'DSHLearn/另一课',sessionId:'s'}))
  await assert.rejects(call({action:'view',directory:h.directory,sessionId:'unrelated'}))
})

test('RC.1 binds the main directory only, even when an extra directory has an identically named lesson',async t=>{
  const {root,tmp,ws,registry,call,session}=env(t)
  const extra=path.join(tmp,'extra')
  for(const folder of [root,extra]){
    const dir=path.join(folder,'DSHLearn','代数')
    fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(dir,'课堂笔记.md'),'<!-- DSHLearn:begin -->\n'+(folder===root?'主目录':'附加目录')+'\n<!-- DSHLearn:end -->')
  }
  ws.path=extra
  ws.defaultEnvironmentId='one'
  registry.environments={mainDirectory:id=>id==='one'?root:extra}
  const list=await call({action:'list'})
  assert.equal(list.length,1)
  const first=await call({action:'view',directory:list[0].directory})
  assert.match(first.rows[0].text,/主目录/u)
  assert.doesNotMatch(JSON.stringify(first),/附加目录/u)
  await assert.rejects(call({action:'list',workspacePath:extra}))
  session.header.cwd=extra
  await assert.rejects(call({action:'view',directory:list[0].directory,sessionId:'s'}))
  ws.defaultEnvironmentId='two'
  await assert.rejects(call({action:'list'}))
  const second=await call({action:'list',workspacePath:extra})
  assert.notEqual(second[0].id,first.id)
})

test('SQLite course identity, old revisions, independent sources, aliases, review convergence and root isolation',t=>{
  const {book,tmp,base,root}=env(t)
  const snap=lessonProjection('s',events)
  const id=book(b=>b.publish(snap))
  const version=book(b=>b.list()[0].version)
  book(b=>{
    b.publish(snap)
    b.publish(lessonProjection('s',events.slice(0,2)))
    assert.equal(b.list()[0].version,version)
    const desktop={...snap,channel:'desktop',source:digest('desktop'),rows:[{id:'u',time:99,text:'来自桌面',who:'user'}],attempts:[],mastery:[]}
    assert.equal(b.publish(desktop),id)
    b.publish({...desktop,revision:100,directory:'新目录/代数'})
    assert.equal(b.byPath('DSHLearn/代数'),b.byPath('新目录/代数'))
    assert.equal(b.view(id).attempts.length,1)
    const key=snap.attempts[0].id
    assert.throws(()=>b.review(id,digest('foreign'),{time:123,outcome:'independent'}))
    b.review(id,key,{time:1100,outcome:'incorrect'},null)
    assert.throws(()=>b.review(id,key,{time:1101,outcome:'assisted'},null))
    b.review(id,key,{time:1102,outcome:'independent'},1100)
    b.review(id,key,{time:1103,outcome:'incorrect'})
    assert.equal(b.view(id).attempts[0].review.outcome,'independent')
    assert.equal(b.view(id,snap.source).rows[0].text,'来自桌面')
  })
  const other=path.join(tmp,'other');fs.mkdirSync(other)
  assert.notEqual(workspaceKey(other),workspaceKey(root))
  assert.equal(withBook(other,b=>b.view(id),base),undefined)
  assert.deepEqual(fs.readdirSync(root),[])
  assert.throws(()=>scanNotes(root,'../private'))
})

test('Rename before first native reply binds the confirmed course and never adopts another course',t=>{
  const {book}=env(t)
  const snap=lessonProjection('s',events)
  book(b=>{
    const id=b.publish(snap)
    const other=b.publish({...snap,source:digest('new'),directory:'DSHLearn/几何',title:'几何'})
    const desktop={...snap,source:digest('desktop'),channel:'desktop',directory:'DSHLearn/线性代数',title:'线性代数',
      rows:[],attempts:[],mastery:[]}
    assert.throws(()=>b.publish({...desktop,directory:'DSHLearn/几何'},id))
    assert.equal(b.publish(desktop,id),id)
    assert.equal(b.byPath(snap.directory),id)
    assert.equal(b.byPath(desktop.directory),id)
    assert.throws(()=>b.publish(desktop,other))
    assert.equal(b.list().length,2)
    assert.equal(b.version(id),b.view(id).version)
  })
})

test('Only an actual lesson user step receives bounded foreign evidence, no replay, no automatic model invocation',async t=>{
  const {api,book,session,call,ctx}=env(t)
  const snap=lessonProjection('external',events)
  book(b=>b.publish(snap))
  const decision={kind:'accept',messages:[user(4,sharedQuestion(snap.attempts[0].id)).data]}
  const args={agent:{session},signal:new AbortController().signal}
  const next=async()=>decision
  const reply=await api.before(args,next)
  assert.equal(reply.messages.length,2)
  assert.equal(reply.messages[1].source.kind,'learnharness-sync')
  assert.match(reply.messages[1].content[0].text,/本轮选中复测题/u)
  assert.equal(decision.messages.length,1)
  const follow={kind:'accept',messages:[user(5,'继续学习').data]}
  assert.equal(await api.before(args,async()=>follow),follow,'Unchanged history must not grow on every answer')
  const repeat=await api.before(args,next)
  assert.match(repeat.messages[1].content[0].text,/本轮选中复测题/u)
  assert.doesNotMatch(repeat.messages[1].content[0].text,/最近对话/u)
  const tool={kind:'accept',messages:[{source:{kind:'tool'}}]}
  assert.equal(await api.before(args,async()=>tool),tool)
  const ordinary={header:session.header,readEvents:async()=>[user(0,'普通会话')]}
  assert.equal(await api.before({...args,agent:{session:ordinary}},next),decision)
  let range
  const long={header:session.header,seq:90000,readEvents:async(...args)=>{range=args;return [user(0,'普通会话')]}}
  assert.equal(await api.before({...args,agent:{session:long}},next),decision)
  assert.deepEqual(range,[0,32])
  const first={...session,readEvents:async()=>[]}
  const initial=await api.before({...args,agent:{session:first}},async()=>({messages:[user(0,start).data]}))
  assert.equal(initial.messages.length,2)
  const nextEvents=[user(0,start),user(1,sharedQuestion(snap.attempts[0].id)),teacher(2,'### 复测题 · 简答\n什么是定义域？'),
    user(3,'【作答 #2】\n把握度：70%\n思路：允许输入的集合'),teacher(4,'### 批改 · 正确\n完整')]
  session.readEvents=async()=>nextEvents
  const view=await call({action:'view',sessionId:'s',directory:snap.directory})
  assert.equal(view.attempts[0].review.outcome,'independent')
  assert.equal(book(b=>b.view(view.id)).attempts.length,1)
  assert.ok(book(b=>b.bySource(pluginSource('s'))))
  let route
  installSync({...ctx,connection:{fetch:{register:v=>{route=v}}},on:()=>{}})
  assert.equal(route.path,'/api/learnharness/sync')
  assert.deepEqual(route.methods,['POST'])
  const response=await route.fetch(new Request('http://localhost'+route.path,{method:'POST',body:'{"type":"other"}'}))
  assert.equal((await response.json()).result.ok,false)
})
