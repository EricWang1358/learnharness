import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as wait} from 'node:timers/promises'
import test from 'node:test'
import {retryBusy,locked} from '../sync/busy.mjs'
import {createSync} from '../sync/host.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'

function fixture(t){
  const parent=fs.realpathSync.native(os.tmpdir())
  const root=fs.mkdtempSync(path.join(parent,'lh-locked-')),base=path.join(root,'private')
  const read=fn=>withBook(root,fn,base)
  read(b=>b.list())
  const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
  t.after(()=>{
    db.close()
    assert.equal(path.dirname(fs.realpathSync.native(root)),parent)
    fs.rmSync(root,{recursive:true,maxRetries:3})
  })
  const ws={id:'one',path:root,sessionIds:['native']}
  const registry={list:()=>[ws],get:id=>id===ws.id?ws:undefined,archivedSessionIds:[]}
  const initial='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："解题"'
  const events=[{seq:0,time:1,type:'user/message',data:{source:{kind:'user'},content:initial}}]
  const session={header:{id:'native',cwd:root},readEvents:async()=>events.slice()}
  const api=createSync({workspaceRegistry:registry,get:k=>k==='sessions'?new Map([['native',session]]):undefined},base)
  const request=(payload={},signal)=>api.request({workspaceId:ws.id,workspacePath:root,action:'view',sessionId:'native',
    directory:'DSHLearn/数学',...payload},signal)
  return {db,registry,read,request,api,events,session}
}

test('a writer held for two seconds allows other work and the original RPC completes after unlock',async t=>{
  const {db,request,read}=fixture(t)
  db.exec('BEGIN IMMEDIATE')
  const timer=wait(2000).then(()=>db.exec('COMMIT'))
  const start=performance.now()
  const result=request()
  let ticks=0
  const heartbeat=setInterval(()=>ticks++,30)
  try{
    await wait(100)
    assert.ok(db.isTransaction)
    assert.deepEqual(read(b=>b.list()),[])
    assert.equal((await request({action:'learning-heatmap'})).ignored,0)
    assert.equal((await result).title,'数学')
    assert.equal(read(b=>b.list()).length,1)
    assert.ok(ticks>=10,'timer work continued during contention')
    t.diagnostic('elapsed '+Math.round(performance.now()-start)+'ms, '+ticks+' heartbeats during contention')
  }finally{clearInterval(heartbeat);await timer}
})

test('a cancelled read and an archived source cannot publish after contention',async t=>{
  const {db,request,registry,read}=fixture(t)
  db.exec('BEGIN IMMEDIATE')
  const controller=new AbortController()
  const first=request({},controller.signal)
  await wait(30)
  controller.abort()
  await assert.rejects(first,{name:'AbortError'})
  const next=request()
  await wait(30)
  registry.archivedSessionIds.push('native')
  db.exec('ROLLBACK')
  await assert.rejects(next)
  assert.deepEqual(read(b=>b.list()),[])
})

test('background native events coalesce and publish the latest committed rows without another poll',async t=>{
  const {api,session,events,db,read}=fixture(t)
  db.exec('BEGIN IMMEDIATE')
  api.observe(session,events[0])
  await wait(30)
  events.push({seq:1,time:2,type:'assistant/message',data:{message:{content:[{type:'text',text:'新讲解'}]}}})
  api.observe(session,events[1])
  await wait(30)
  db.exec('COMMIT')
  for(let i=0;i<40&&!db.prepare('SELECT 1 FROM source').get();i++)await wait(25)
  const rows=read(b=>b.view(b.byPath('DSHLearn/数学'))?.rows)
  assert.equal(rows?.length,2)
  assert.equal(rows.at(-1).text,'新讲解')
})

test('only explicit busy errors may retry, including extended SQLite result codes',async()=>{
  assert.ok(locked({code:'ERR_SQLITE_ERROR',errcode:5|256}))
  assert.ok(locked({code:'ERR_SQLITE_ERROR',errcode:6}))
  for(const error of [Error('database is locked'),{code:'ERR_SQLITE_ERROR',errcode:19}]){
    let calls=0
    await assert.rejects(retryBusy(()=>{calls++;throw error}),value=>value===error)
    assert.equal(calls,1)
  }
  let tries=0
  const busy={code:'ERR_SQLITE_ERROR',errcode:5}
  await assert.rejects(retryBusy(()=>{tries++;throw busy},{timeout:30}),value=>value===busy)
  assert.ok(tries>=2&&tries<8)
})
