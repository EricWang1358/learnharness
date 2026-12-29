import assert from 'node:assert/strict'
import test from 'node:test'
import {courseCatalog} from '../src/catalog.js'

const item=(id,directory='DSHLearn/'+id)=>({id,directory,channels:['plugin']})
const result=(courses,retryIds=[],failures=[])=>({courses,retryIds,
  failures:[...failures,...retryIds.map(id=>({kind:'session',id,retryable:true}))]})
const signal=new AbortController().signal
const ids=r=>r.courses.map(x=>x.id)

test('A lost second page keeps confirmed courses and retries only unconfirmed pages in bounded batches',async()=>{
  const all=Array.from({length:267},(_,i)=>String(i))
  const requests=[]
  const read=courseCatalog(async(ws,payload)=>{
    requests.push(payload.sessionIds)
    if(requests.length===2)throw Error('connection lost')
    return result([item('first')],requests.length===1?['5']:[])
  },{},'DSHLearn')
  const partial=await read(all,signal)
  assert.deepEqual(ids(partial),['first'])
  assert.ok(partial.incomplete && partial.autoRetry)
  assert.ok((await read(undefined,signal)).incomplete)
  assert.equal((await read(undefined,signal)).incomplete,false)
  assert.equal((await read(undefined,signal)).incomplete,false)
  assert.deepEqual(requests.map(p=>p.length),[250,17,12,6,0])
  assert.deepEqual(requests.slice(2).flat(),[...all.slice(250),'5'])
})

test('Continuous failures rotate behind untried IDs and stale rows disappear only after a complete response',async()=>{
  const all=Array.from({length:15},(_,i)=>String(i))
  const requests=[]
  const read=courseCatalog(async(ws,p)=>{
    requests.push(p.sessionIds)
    if(requests.length===1)return result([item('old')],all)
    if(requests.length===2)return result([item('new')],all.slice(12).concat('0'))
    return result([item('new')])
  },{},'DSHLearn')
  await read(all,signal)
  const partial=await read(undefined,signal)
  assert.deepEqual(ids(partial),['new','old'])
  const complete=await read(undefined,signal)
  assert.deepEqual(ids(complete),['new'])
  assert.deepEqual(requests[2],['12','13','14','0'])
  assert.equal(complete.incomplete,false)
})

test('File fallback cannot conceal a catalog outage. Recovery replaces fallback entries without duplicates',async()=>{
  let ready=false
  const calls=[]
  const read=courseCatalog(async(ws,p)=>{
    calls.push(p.sessionIds)
    if(!ready)throw Error('local service down')
    return [item('math')]
  },{},'DSHLearn')
  const offline=await read(['a'],signal,async()=>({status:'ready',courses:[{directory:'DSHLearn/math',course:'math'}],reasons:[]}))
  assert.ok(offline.incomplete && offline.autoRetry)
  assert.equal(offline.courses.length,1)
  ready=true
  assert.deepEqual(ids(await read(undefined,signal)),['math'])
  assert.deepEqual(calls,[['a'],['a']])
})

test('file pagination survives a failed read until the shared catalog fully recovers',async()=>{
  let stage=0
  const read=courseCatalog(async()=>{
    if(!stage)throw Error('offline')
    return result([item('math')],stage===1?['a']:[])
  },{},'DSHLearn')
  const page={status:'ready',courses:[{directory:'DSHLearn/math'},{directory:'DSHLearn/art'}],
    reasons:['仅检查了前 40 个候选目录'],more:true}
  await read(['a'],signal,async()=>page)
  const failed=await read(['a'],signal,async()=>({status:'error',message:'未完成读取'}))
  assert.ok(failed.more)
  assert.match(failed.reasons.join(' '),/未完成读取/)
  stage=1
  const partial=await read(undefined,signal)
  assert.deepEqual(ids(partial),['math',undefined])
  assert.ok(partial.more)
  stage=2
  const recovered=await read(undefined,signal)
  assert.deepEqual(ids(recovered),['math'])
  assert.ok(!recovered.more && !recovered.incomplete)
})

test('A cancelled response cannot replace a newer catalog, forward a failed ID or copy course contents into diagnostics',async()=>{
  const stale=new AbortController()
  let release
  const calls=[]
  const read=courseCatalog(async(ws,p)=>{
    calls.push(p.sessionIds)
    if(calls.length===1)return new Promise(resolve=>{release=resolve})
    return result([item('live')],[],[{kind:'notes',retryable:true,error:'private file text'}])
  },{},'DSHLearn')
  const old=read(['old'],stale.signal)
  stale.abort()
  const current=await read(['live'],signal)
  release(result([item('old')],['old']))
  await assert.rejects(old,{name:'AbortError'})
  const next=await read(undefined,signal)
  assert.deepEqual(ids(current),['live'])
  assert.deepEqual(ids(next),['live'])
  assert.deepEqual(calls.at(-1),[])
  assert.doesNotMatch(JSON.stringify(next),/private file text/u)
  assert.match(next.reasons[0],/课程文件/u)
})

test('An unanswered retry page rotates and shrinks until broken IDs are isolated, then fully recovers',async()=>{
  const all=Array.from({length:13},(_,i)=>String(i))
  const requests=[], imported=new Set(), broken=new Set(['0','4'])
  const read=courseCatalog(async(ws,p)=>{
    requests.push(p.sessionIds)
    if(p.sessionIds.some(id=>broken.has(id)))throw Error('unavailable')
    for(const id of p.sessionIds)imported.add(id)
    return result([...imported].map(id=>item(id)))
  },{},'DSHLearn')
  await read(all,signal)
  for(let i=0;i<20;i++){
    const view=await read(undefined,signal)
    assert.ok(view.incomplete && view.autoRetry)
  }
  assert.deepEqual(requests[1],all.slice(0,12))
  assert.equal(requests[2][0],'12')
  assert.deepEqual(imported,new Set(all.filter(id=>!broken.has(id))))
  assert.deepEqual(new Set(requests.slice(-2).flat()),broken)
  assert.ok(requests.slice(-2).every(page=>page.length===1))
  broken.clear()
  await read(undefined,signal)
  const complete=await read(undefined,signal)
  assert.equal(complete.incomplete,false)
  assert.deepEqual(new Set(ids(complete)),new Set(all))
  await read(undefined,signal)
  assert.deepEqual(requests.at(-1),[])
})

test('A legacy empty response gets one bounded second pass and an honest compatibility notice until upgrade',async()=>{
  const all=Array.from({length:13},(_,i)=>String(i))
  const requests=[], imported=new Set()
  let upgraded=false
  const read=courseCatalog(async(ws,p)=>{
    requests.push(p.sessionIds)
    if(requests.length===1)return []
    for(const id of p.sessionIds)imported.add(id)
    const courses=[...imported].map(id=>item(id))
    return upgraded?result(courses):courses
  },{},'DSHLearn')
  const initial=await read(all,signal)
  assert.ok(initial.incomplete && initial.autoRetry)
  assert.match(initial.reasons.join(' '),/旧版宿主.*待补读/u)
  assert.equal((await read(undefined,signal)).courses.length,12)
  const retried=await read(undefined,signal)
  assert.deepEqual(ids(retried),all)
  assert.ok(retried.incomplete && !retried.autoRetry)
  const idle=await read(undefined,signal)
  assert.match(idle.reasons.join(' '),/旧版宿主/u)
  upgraded=true
  assert.equal((await read(undefined,signal)).incomplete,false)
  assert.deepEqual(requests,[all,all.slice(0,12),all.slice(12),[],[]])
})

test('A legacy nonempty response can also hide a missed session and does not trigger endless full scans',async()=>{
  const requests=[]
  const read=courseCatalog(async(ws,p)=>{
    requests.push(p.sessionIds)
    return requests.length===1?[item('ok')]:[item('ok'),item('later')]
  },{},'DSHLearn')
  const initial=await read(['ok','later'],signal)
  assert.deepEqual(ids(initial),['ok'])
  assert.ok(initial.incomplete && initial.autoRetry)
  assert.deepEqual(ids(await read(undefined,signal)),['ok','later'])
  await read(undefined,signal)
  const emptyScope=await read([],signal)
  assert.ok(!emptyScope.incomplete && !emptyScope.autoRetry)
  assert.deepEqual(requests,[['ok','later'],['ok','later'],[],[]])
})
