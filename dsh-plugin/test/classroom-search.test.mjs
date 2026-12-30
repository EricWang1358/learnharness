import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {classroomSearch,withBook,digest,workspaceKey} from '../sync/store.mjs'
import {searchClassrooms} from '../sync/classroom-search.mjs'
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
  for(const page of [Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1,-1,0.5,'1'])await assert.rejects(read('a',{page}))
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

test('replacing a source during a yielded scan never counts two versions or pins the writer',async t=>{
  const {spaces,file,publish,read}=fixture(t)
  const original=[row(0,'唯一命中原题'),...Array.from({length:130},(_,i)=>row(i+1,'背景材料'))]
  publish(0,{rows:original})
  const first=await read('唯一命中')
  for(const edit of [false,true]){
    // Advance time only after the first match so the actual loop yields
    // during the source. No machine-speed or setTimeout assumptions.
    let clock=0
    const entered=Promise.withResolvers()
    const timer=t.mock.method(Date,'now',()=>clock)
    const pending=searchClassrooms([spaces[0]],{query:'唯一命中'},{
      workspaceKey,open:()=>new DatabaseSync(file,{readOnly:true}),
      digest:value=>{clock=20;entered.resolve();return digest(value)},
    })
    await entered.promise
    timer.mock.restore()
    assert.equal(clock,20)
    const updated=[edit?row(0,'唯一命中订正'):original[0],...original.slice(1),row(200,'追加背景')]
    publish(0,{revision:edit?3:2,rows:updated})
    const during=await pending
    assert.equal(during.total,1)
    assert.deepEqual(during.items,first.items)
    assert.equal(during.unavailable,0)
    assert.equal((await read('唯一命中')).items[0].snippet,updated[0].text)
  }
  assert.equal((await read('唯一命中',{focus:first.items[0].key})).detail,undefined)
})

test('a new head result cannot displace a page boundary; changed hits require an explicit restart',async t=>{
  const {publish,read,base,spaces}=fixture(t)
  const rows=Array.from({length:25},(_,i)=>row(i,'全局关键词 '+(i+1)))
  publish(0,{rows})
  const first=await read('全局关键词')
  const secondBefore=await read('全局关键词',{page:1})
  const latest=row(25,'全局关键词 26')
  publish(0,{revision:2,rows:[...rows,latest,row(27,'无关文字')]})
  const second=await read('全局关键词',{cursor:first.nextCursor})
  assert.deepEqual(second.items,secondBefore.items)
  assert.equal(second.total,25)
  assert.equal(second.newer,1)
  assert.equal((await read('全局关键词')).total,26)
  assert.deepEqual((await read('全局关键词',{cursor:second.previousCursor})).items,first.items)
  const tail=await read('全局关键词',{cursor:second.nextCursor})
  assert.equal(tail.more,false)
  assert.equal(tail.items.length,5)
  assert.equal(new Set([...first.items,...second.items,...tail.items].map(hit=>hit.key)).size,25)
  assert.doesNotMatch(JSON.stringify(second.nextCursor),/全局关键词|DSHLearn|\.sqlite|同名/)
  const cursor=second.nextCursor
  for(const invalid of [null,{},'next',{...cursor,direction:'sideways'},{...cursor,first:{key:'?',time:1}}])
    await assert.rejects(read('全局关键词',{cursor:invalid}))
  await assert.rejects(read('全局关键词',{cursor,focus:first.items[0].key}))
  assert.equal((await read('关键词',{cursor})).changed,true)
  assert.equal((await classroomSearch([spaces[0]],{query:'全局关键词',cursor},base)).changed,true)
  publish(0,{revision:3,rows:[row(0,'全局关键词 订正'),...rows.slice(1),latest]})
  const changed=await read('全局关键词',{cursor})
  assert.equal(changed.changed,true)
  assert.deepEqual(changed.items,[])
  const restarted=await read('全局关键词')
  publish(0,{revision:4,rows:[...rows.slice(1),latest]})
  assert.equal((await read('全局关键词',{cursor:restarted.nextCursor})).changed,true)
})

test('a late lesson link cannot outlive cancellation or a concurrent correction to the selected source',async t=>{
  const {base,spaces,publish,read}=fixture(t)
  publish(0,{rows:[row(0,'原题内容')]})
  const focus=(await read('原题')).items[0].key
  for(const cancel of [true,false]){
    const gate=Promise.withResolvers(),entered=Promise.withResolvers()
    const ctrl=new AbortController()
    const pending=classroomSearch(spaces,{query:'原题',focus},base,ctrl.signal,()=>{
      entered.resolve()
      return gate.promise
    })
    await entered.promise
    if(cancel)ctrl.abort()
    else publish(0,{revision:2,rows:[row(0,'原题已更正')]})
    gate.resolve({sessionId:'outdated'})
    if(cancel)await assert.rejects(pending,{name:'AbortError'})
    else assert.equal((await pending).detail,undefined)
  }
})

test('more than 1,000 tied hits can be read in both directions without gaps, duplicates or oversized pages',async t=>{
  const {publish,read}=fixture(t)
  const rows=Array.from({length:1013},(_,i)=>({...row(i,'同一秒 '+i),time:10}))
  publish(0,{rows})
  const keys=[]
  let result=await read('同一秒')
  for(;;){
    assert.equal(result.total,rows.length)
    assert.ok(result.items.length>0&&result.items.length<=10)
    keys.push(...result.items.map(item=>item.key))
    if(!result.more)break
    assert.ok(result.nextCursor)
    assert.ok(keys.length<rows.length)
    result=await read('同一秒',{cursor:result.nextCursor})
  }
  assert.equal(keys.length,rows.length)
  assert.equal(new Set(keys).size,rows.length)
  assert.deepEqual(keys,[...keys].sort())
  assert.equal(result.nextCursor,undefined)
  const previous=await read('同一秒',{cursor:result.previousCursor})
  assert.deepEqual(previous.items.map(item=>item.key),keys.slice(1000,1010))
  const hundredth=await read('同一秒',{page:99})
  assert.equal(hundredth.more,true)
  assert.deepEqual((await read('同一秒',{page:100})).items,previous.items)
  assert.deepEqual((await read('同一秒',{page:101})).items,result.items)
  assert.deepEqual((await read('同一秒',{page:100,cursor:hundredth.nextCursor})).items,previous.items)
  assert.deepEqual((await read('同一秒',{cursor:previous.previousCursor})).items,hundredth.items)
  const ctrl=new AbortController()
  const pending=read('同一秒',{cursor:hundredth.nextCursor},ctrl.signal)
  ctrl.abort()
  await assert.rejects(pending,{name:'AbortError'})
})

test('legacy offsets beyond the first window are bounded, including a huge out-of-range page',async t=>{
  const {publish,file,spaces}=fixture(t)
  publish(0,{rows:Array.from({length:2012},(_,i)=>row(i,'查找 '+i))})
  let scans=0
  const page=n=>searchClassrooms([spaces[0]],{query:'查找',page:n},{
    workspaceKey,digest,open:()=>{scans++;return new DatabaseSync(file,{readOnly:true})},
  })
  assert.deepEqual(await page(10**12),{items:[],total:2012,unavailable:0,more:false})
  assert.equal(scans,1)
  const last=await page(201)
  assert.deepEqual(last.items.map(hit=>hit.snippet),['查找 1','查找 0'])
  assert.equal(last.more,false)
  assert.equal(scans,4)
})

test('a temporary exclusive writer does not hide a hit or its lesson link; waiting can be cancelled',async t=>{
  const {base,spaces,file,publish,read}=fixture(t)
  publish(0,{rows:[row(0,'唯一命中')]})
  const writer=new DatabaseSync(file)
  let release
  function hold(duration=30){
    writer.exec('BEGIN EXCLUSIVE')
    release=setTimeout(()=>writer.exec('COMMIT'),duration)
  }
  try{
    // A desktop sync of a 12,500-row projection was observed holding the
    // writer beyond 400 ms. A partial response must not hide the only hit.
    hold(500)
    const found=await read('唯一命中')
    assert.equal(found.unavailable,0)
    assert.equal(found.total,1)
    const focus=found.items[0].key
    let resolves=0
    const detail=await classroomSearch(spaces,{query:'唯一命中',focus},base,undefined,()=>{
      resolves++
      hold()
      return {sessionId:'lesson'}
    })
    assert.equal(resolves,1,'only the read-only stamp is retried')
    assert.equal(detail.unavailable,0)
    assert.equal(detail.detail.target.sessionId,'lesson')
    for(const stamp of [false,true]){
      const ctrl=new AbortController()
      const lock=()=>{
        writer.exec('BEGIN EXCLUSIVE')
        setImmediate(()=>ctrl.abort())
      }
      if(!stamp)lock()
      await assert.rejects(classroomSearch(spaces,{query:'唯一命中',...(stamp&&{focus})},base,ctrl.signal,lock),{name:'AbortError'})
      writer.exec('ROLLBACK')
    }
    writer.exec('BEGIN EXCLUSIVE')
    const locked=await read('唯一命中')
    assert.equal(locked.unavailable,1,'persistent locks still report incomplete results')
    writer.exec('ROLLBACK')
    assert.equal((await read('唯一命中')).total,1)
  }finally{clearTimeout(release);writer.close()}
})

test('busy between sources releases the reader and retries the exact boundary without replaying hits',async t=>{
  const {spaces,file,publish,read}=fixture(t)
  const first='a'.repeat(64)
  publish(0,{source:first,rows:[row(1,'共同关键词 1')]})
  publish(0,{source:'b'.repeat(64),rows:[row(2,'共同关键词 2')]})
  const expected=await read('共同关键词')
  const after=[]
  let open=0,duringWait
  const result=await searchClassrooms(spaces.slice(0,1),{query:'共同关键词'},{
    workspaceKey,digest,open(){
      const db=new DatabaseSync(file,{readOnly:true})
      open++
      return {exec:sql=>db.exec(sql),close(){db.close();open--},prepare(sql){
        const statement=db.prepare(sql)
        return {get(...params){
          after.push(params[0])
          if(after.length===2){
            queueMicrotask(()=>{duringWait=open})
            throw Object.assign(Error('writer has the lock'),{code:'ERR_SQLITE_ERROR',errcode:5})
          }
          return statement.get(...params)
        }}
      }}
    },
  })
  assert.equal(duringWait,0)
  assert.equal(open,0)
  assert.deepEqual(after,['',first,first,'b'.repeat(64)])
  assert.deepEqual(result,expected)
})

test('opaque groups join both channels of one course, never same titles in other courses or roots',async t=>{
  const {publish,read}=fixture(t)
  publish(0,{rows:[row(1,'共同关键词 1')]})
  publish(0,{source:digest('plugin'),channel:'plugin',rows:[row(2,'共同关键词 2')]})
  publish(0,{source:digest('other'),directory:'另一目录/同名',rows:[row(3,'共同关键词 3')]})
  publish(1,{rows:[row(4,'共同关键词 4')]})
  const {items}=await read('共同关键词')
  assert.equal(items.length,4)
  assert.ok(items.every(r=>/^[a-f0-9]{64}$/.test(r.group)&&r.title==='同名'))
  assert.equal(items[2].group,items[3].group)
  assert.equal(new Set(items.map(r=>r.group)).size,3)
  assert.deepEqual((await read('共同关键词')).items,items)
})
