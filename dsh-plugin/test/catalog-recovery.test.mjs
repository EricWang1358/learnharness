import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {courseCatalog} from '../src/catalog.js'
import {createSync} from '../sync/host.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'

const start=id=>[{
  type:'user/message',seq:0,time:1,data:{source:{kind:'user'},content:
    '/learnharness 续学\n课程名："'+id+'"\n课程目录："DSHLearn/'+id+'"\n本次主题："模拟课堂"'},
}]
function suite(t,ids=['ok','later']) {
  const temp=fs.realpathSync.native(os.tmpdir())
  const home=fs.mkdtempSync(path.join(temp,'catalog-recovery-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),temp)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(home,'work'),base=path.join(home,'library')
  fs.mkdirSync(root)
  withBook(root,book=>book.list(),base)
  const ws={id:'w',path:root,sessionIds:ids.slice()}
  const registry={list:()=>[ws],get:id=>id===ws.id?ws:undefined,archivedSessionIds:[]}
  const reads=[],faults=new Map()
  const ctx={workspaceRegistry:registry,get:name=>name==='sessions'?{
    get:id=>({header:{id,cwd:ws.path},async readEvents(){
      reads.push(id)
      if(faults.has(id))return faults.get(id)()
      return start(id)
    }}),
  }:undefined}
  const make=()=>{
    const api=createSync(ctx,base)
    return (sessionIds=[],extra={})=>api.request({action:'list',workspaceId:ws.id,workspacePath:ws.path,
      sessionIds,diagnostics:true,...extra})
  }
  const database=()=>new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
  const lock=async callback=>{
    const db=database()
    try{db.exec('BEGIN IMMEDIATE');await callback()}finally{db.close()}
  }
  return {ws,registry,root,home,make,list:make(),reads,faults,lock,database}
}
const fail=()=>{throw Error('file path, session content and provider data must not appear')}
const retry=id=>({kind:'session',id,retryable:true})

test('legacy array callers recover a failed first import on the next empty poll',async t=>{
  const {list,lock,reads}=suite(t)
  const legacy=ids=>list(ids,{diagnostics:false})
  await lock(async()=>assert.deepEqual(await legacy(['later']),[]))
  assert.deepEqual((await legacy([])).map(x=>x.title),['later'])
  assert.equal((await legacy([])).length,1)
  assert.deepEqual(reads,['later','later'])
})

test('one busy writer preserves a healthy course and only defers unpublished sources',async t=>{
  const {make,reads,lock}=suite(t,['ok','a','b','c'])
  const first=await make()(['ok'])
  const list=make()
  assert.equal(first.courses.length,1)
  await lock(async()=>{
    const partial=await list(['a','ok','b','c'])
    assert.deepEqual(partial.courses,first.courses)
    assert.deepEqual(partial.retryIds,['a','b','c'])
    assert.deepEqual(partial.failures,partial.retryIds.map(retry))
  })
  reads.length=0
  const complete=await list()
  assert.equal(complete.courses.length,4)
  assert.deepEqual(complete.failures,[])
  assert.deepEqual(complete.retryIds,[])
  assert.deepEqual(reads,['a','b','c'])
})

test('more than two full pages survive idle scope eviction without truncating the retry queue',async t=>{
  const ids=Array.from({length:503},(_,i)=>'session-'+i)
  const {list,reads,faults}=suite(t,ids)
  for(const id of ids)faults.set(id,fail)
  await list(ids.slice(0,250))
  await list(ids.slice(250,500))
  const last=await list(ids.slice(500))
  assert.deepEqual(last.retryIds,ids)
  assert.deepEqual(last.failures,ids.map(retry))
  for(let i=0;i<36;i++)await list([],{output:'empty-'+i})
  reads.length=0
  const next=await list()
  assert.equal(next.retryIds.length,503)
  assert.deepEqual(reads,ids.slice(0,12))
  await assert.rejects(list(ids.slice(0,251)))
})

test('overlapping windows cannot requeue an older failure after a successful publication',async t=>{
  const {list,reads,faults}=suite(t)
  const waiting=Promise.withResolvers()
  const entered=Promise.withResolvers()
  faults.set('later',()=>{entered.resolve();return waiting.promise})
  const first=list(['later'])
  await entered.promise
  const poll=list([])
  faults.clear()
  waiting.reject(Error('temporary journal outage'))
  assert.deepEqual((await first).retryIds,['later'])
  assert.equal((await poll).courses.length,1)
  assert.deepEqual((await list()).failures,[])
  assert.deepEqual(reads,['later','later'])
})

test('malformed native data is only retried on explicit refresh, with no raw errors in diagnostics',async t=>{
  const {list,reads,faults}=suite(t)
  faults.set('later',()=>{throw new RangeError('private session data')})
  const page=await list(['later','ok'])
  assert.deepEqual(page.failures,[{kind:'session',id:'later',retryable:false}])
  assert.deepEqual(page.retryIds,[])
  assert.equal(page.courses.length,1)
  faults.clear()
  assert.deepEqual((await list()).failures,page.failures)
  assert.deepEqual(reads,['later','ok'])
  assert.deepEqual((await list(['later'])).failures,[])
})

test('failures survive other pages, rotate fairly, and are recoverable from client hints after a restart',async t=>{
  const ids=Array.from({length:29},(_,i)=>'s'+i)
  const {list,make,reads,faults}=suite(t,[...ids,'ok'])
  for(const id of ids)faults.set(id,fail)
  assert.deepEqual((await list(ids)).failures,ids.map(retry))
  const otherPage=await list(['ok'])
  assert.equal(otherPage.courses.length,1)
  assert.deepEqual(otherPage.retryIds,ids)
  reads.length=0
  for(let i=0;i<3;i++){
    const before=reads.length
    await list()
    assert.ok(reads.length-before<=12)
  }
  assert.deepEqual([...new Set(reads)],ids)
  faults.clear()
  const restarted=make()
  reads.length=0
  const recovered=await restarted(['s1','s2','s1','unknown'])
  assert.equal(recovered.courses.length,3)
  assert.deepEqual(recovered.retryIds,[])
  await restarted([])
  assert.deepEqual(reads,['s1','s2'])
})

test('the real discovery client carries a failed session across host restart and stops once confirmed',async t=>{
  const {list,make,reads,faults}=suite(t)
  let host=list
  const client=courseCatalog((ws,page)=>host(page.sessionIds,page),{},'DSHLearn')
  const signal=new AbortController().signal
  faults.set('later',fail)
  const partial=await client(['ok','later'],signal)
  assert.deepEqual(partial.courses.map(c=>c.title),['ok'])
  assert.ok(partial.incomplete && partial.autoRetry)
  assert.doesNotMatch(JSON.stringify(partial),/file path|provider data/)
  host=make()
  faults.clear()
  reads.length=0
  const recovered=await client(undefined,signal)
  assert.equal(recovered.courses.length,2)
  assert.ok(!recovered.incomplete && !recovered.autoRetry)
  await client(undefined,signal)
  assert.deepEqual(reads,['later'])
})

test('retries stay with their workspace, root and output, drop archived and removed ids, and retire non-lessons',async t=>{
  const {ws,registry,root,home,list,reads,faults}=suite(t,['a','b','c'])
  for(const id of ws.sessionIds)faults.set(id,fail)
  assert.equal((await list(ws.sessionIds)).failures.length,3)
  reads.length=0
  ws.id='other'
  assert.deepEqual((await list()).retryIds,[])
  ws.id='w'
  ws.path=path.join(home,'elsewhere')
  fs.mkdirSync(ws.path)
  assert.deepEqual((await list()).retryIds,[])
  ws.path=root
  assert.deepEqual((await list([],{output:'Another'})).retryIds,[])
  assert.deepEqual(reads,[])
  registry.archivedSessionIds=['a']
  ws.sessionIds=['a','c']
  faults.set('c',()=>[])
  assert.deepEqual((await list()).failures,[])
  await list()
  assert.deepEqual(reads,['c'])
})

test('an unreadable catalog retains the last good view, marks missing work, and never invents a complete empty result',async t=>{
  const {list,make,database,reads}=suite(t)
  const first=await list(['ok'])
  const db=database()
  try{
    db.exec('PRAGMA user_version=99')
    const partial=await list(['later'])
    assert.deepEqual(partial.courses,first.courses)
    assert.deepEqual(partial.retryIds,['later'])
    assert.ok(partial.failures.some(f=>f.kind==='catalog'))
    const cold=make()
    assert.deepEqual((await cold()).failures,[{kind:'catalog',retryable:true}])
    await assert.rejects(cold([],{diagnostics:false}))
    db.exec('PRAGMA user_version=1')
  }finally{db.close()}
  reads.length=0
  const ready=await list()
  assert.equal(ready.courses.length,2)
  assert.deepEqual(ready.failures,[])
  assert.deepEqual(reads,['later'])
})

test('unreadable managed notes are reported without disclosing their path, then recover',async t=>{
  const {list,root}=suite(t)
  const folder=path.join(root,'DSHLearn','private-note')
  fs.mkdirSync(folder,{recursive:true})
  const file=path.join(folder,'课堂笔记.md')
  fs.writeFileSync(file,Buffer.from([0xff]))
  fs.writeFileSync(path.join(folder,'学习进度.md'),'<!-- learnharness:course:v1 -->\n')
  const partial=await list(['ok'])
  assert.deepEqual(partial.failures,[{kind:'notes',retryable:true}])
  assert.deepEqual(partial.retryIds,[])
  assert.equal(partial.courses.length,1)
  assert.ok(!JSON.stringify(partial).includes('private-note'))
  fs.writeFileSync(file,'可读取的笔记')
  const all=await list()
  assert.equal(all.courses.length,2)
  assert.deepEqual(all.failures,[])
})
