import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {classroomSearch,withBook,digest,workspaceKey} from '../sync/store.mjs'
import {createSync} from '../sync/host.mjs'
import {lessonProjection} from '../sync/plugin.mjs'

function fixture(t){
  const parent=fs.realpathSync.native(os.tmpdir())
  const dir=fs.mkdtempSync(path.join(parent,'lh-find-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(dir)),parent)
    fs.rmSync(dir,{recursive:true,maxRetries:3})
  })
  const spaces=['one','two'].map(id=>{
    const root=path.join(dir,id)
    fs.mkdirSync(root)
    return {id,root}
  })
  const base=path.join(dir,'private')
  const publish=(i,values)=>withBook(spaces[i].root,book=>book.publish({
    channel:'desktop',source:digest('main'),directory:'DSHLearn/同名',title:'同名',
    attempts:[],mastery:[],rows:[],revision:1,updated:10,...values,
  }),base)
  const file=path.join(base,workspaceKey(spaces[0].root)+'.sqlite')
  const read=(query,extra={},signal)=>classroomSearch(spaces,{query,...extra},base,signal)
  return {base,file,spaces,publish,read}
}
const row=(i,text,tag='question')=>({id:digest(String(i)),time:100+i,who:tag==='answer'?'user':'teacher',tag,text})

test('read-only search does not create books, leak hidden data, or return stale contexts',async t=>{
  const {base,file,read,publish}=fixture(t)
  assert.equal((await read('anything')).total,0)
  assert.equal(fs.existsSync(base),false)
  for(const q of ['',null,' ','a'.repeat(129)])await assert.rejects(read(q))
  for(const page of [100,-1,0.5,'1'])await assert.rejects(read('a',{page}))
  publish(0,{rows:[row(1,'前文'),{...row(2,'Café 计算 a[0] + c++ <b>测试</b>'),tool:'HIDDEN'},
    row(3,'后文','answer'),row(4,'HIDDEN','note')],progress:'HIDDEN',mastery:[{time:123,name:'HIDDEN',correct:true}]})
  const before=fs.readFileSync(file)
  const {items,total}=await read('CAFE\u0301 c++ A[0]')
  assert.equal(total,1)
  assert.equal((await read('HIDDEN')).total,0)
  const focus=items[0].key
  const {detail}=await read('计算',{focus})
  assert.deepEqual(detail.lines.map(r=>r.selected),[false,true,false])
  assert.doesNotMatch(JSON.stringify([items,detail]),/HIDDEN|DSHLearn|\.sqlite/)
  assert.equal((await read('无关',{focus})).detail,undefined)
  assert.deepEqual(fs.readFileSync(file),before)
  publish(0,{revision:2,rows:[row(2,'计算已经订正')]})
  assert.equal((await read('计算',{focus})).detail,undefined)
  assert.equal((await read('订正')).total,1)
})

test('separate workspaces, stable pages, scoped queries, offline roots, cancellation and legacy attempts',async t=>{
  const {base,file,spaces,publish,read}=fixture(t)
  publish(0,{rows:Array.from({length:19},(_,i)=>row(i,'题目 '+i))})
  publish(1,{kind:'practice',channel:'plugin',attempts:[{id:digest('old'),time:999,question:'旧题目',answer:'火星',feedback:'正确',grade:'correct'}]})
  assert.equal((await read('题目',{kind:'practice'})).total,1)
  assert.equal((await read('题目',{kind:'teach'})).total,19)
  const first=await read('题目'),second=await read('题目',{page:1})
  assert.equal(first.total,20)
  assert.equal(first.items[0].space,'two')
  assert.equal(first.more,true)
  assert.equal(second.more,false)
  assert.equal(new Set([...first.items,...second.items].map(r=>r.key)).size,20)
  assert.equal((await read('火星')).items[0].who,'user')
  assert.equal((await read('正确')).items[0].tag,'feedback')
  const ctrl=new AbortController()
  const pending=read('题目',{},ctrl.signal)
  ctrl.abort()
  await assert.rejects(pending,{name:'AbortError'})
  const db=new DatabaseSync(file)
  try{db.exec("UPDATE source SET body='broken'")}finally{db.close()}
  const partial=await classroomSearch([...spaces,spaces[1],{root:base+'/offline'}],{query:'题目'},base)
  assert.equal(partial.unavailable,2)
  assert.equal(partial.total,1)
})

test('the local plugin resolves only owning, non-archived sessions, with validated workspace paths',async t=>{
  const {base,spaces,publish}=fixture(t)
  const {id,root}=spaces[0]
  const ws={id,path:root,sessionIds:['lesson'],archivedSessionIds:[]}
  const events=[
    {seq:0,time:90,type:'user/message',data:{source:{kind:'user'},content:'/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："复习"'}},
    {seq:1,time:91,type:'assistant/message',data:{message:{content:[{type:'text',text:'函数的极限'}]}}},
  ]
  publish(0,lessonProjection('lesson',events))
  let reads=0
  const session={header:{id:'lesson',cwd:root},readEvents:async()=>{reads++;return events}}
  const api=createSync({workspaceRegistry:{get:key=>key===id?ws:null,list:()=>[ws],archivedSessionIds:ws.archivedSessionIds},
    get:key=>key==='sessions'&&new Map([['lesson',session]])},base)
  const search=extra=>api.request({action:'classroom-search',query:'极限',...extra})
  const hit=(await search()).items[0]
  assert.equal(hit.channel,'plugin')
  const focus=hit.key
  assert.equal(reads,0)
  await assert.rejects(search({workspaceId:id,workspacePath:spaces[1].root}))
  assert.deepEqual((await search({focus,workspaceId:id,workspacePath:root})).detail.target,
    {workspaceId:id,sessionId:'lesson',course:'数学',directory:'DSHLearn/数学',searchAnchor:1})
  ws.archivedSessionIds.push('lesson')
  assert.equal((await search({focus})).detail.target,undefined)
  assert.equal(reads,1)
})
