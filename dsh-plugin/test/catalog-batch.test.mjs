import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import io from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {courseCatalog} from '../src/catalog.js'
import {createSync} from '../sync/host.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'
import {noteBatches} from '../sync/note-index.mjs'

function library(t){
  const parent=fs.realpathSync.native(os.tmpdir())
  const folder=fs.mkdtempSync(path.join(parent,'lh-batch-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(folder)),parent)
    fs.rmSync(folder,{recursive:true,force:true,maxRetries:3})
  })
  const base=path.join(folder,'private'),root=path.join(folder,'workspace')
  fs.mkdirSync(root)
  const sessions=new Map(),ws={id:'w',path:root,sessionIds:[]}
  const registry={get:()=>ws,list:()=>[ws],archivedSessionIds:[]}
  const api=createSync({workspaceRegistry:registry,get:key=>key==='sessions'?sessions:undefined},base)
  const call=(action,extra,signal)=>api.request({action,workspaceId:'w',workspacePath:root,...extra},signal)
  const list=(ids=[],signal,verifyNotes=false)=>call('list',{sessionIds:ids,diagnostics:true,verifyNotes},signal)
  const note=(title,text=title)=>{
    const dir=path.join(root,'DSHLearn',title)
    fs.mkdirSync(dir,{recursive:true})
    const file=path.join(dir,'课堂笔记.md')
    fs.writeFileSync(file,'<!-- DSHLearn:begin -->\n'+text+'\n<!-- DSHLearn:end -->')
    return file
  }
  const database=()=>new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
  const book=fn=>withBook(root,fn,base)
  const read=title=>book(b=>b.view(b.byPath('DSHLearn/'+title)))
  const lesson=id=>{
    const start='/learnharness 续学\n课程名："'+id+'"\n课程目录："DSHLearn/'+id+'"\n本次主题："教学"'
    const events=[{type:'user/message',seq:0,time:100,data:{source:{kind:'user'},content:start}},
      {type:'assistant/message',seq:1,time:200,data:{message:{content:'第一课'}}}]
    ws.sessionIds.push(id)
    sessions.set(id,{header:{id,cwd:root},readEvents:async()=>events})
    return events
  }
  const now=Date.now
  t.mock.method(Date,'now',()=>now()+10000)
  return {ws,base,root,list,note,read,lesson,book,database,call}
}

test('manual refresh rechecks unchanged files only on the first ID page',async t=>{
  const f=library(t)
  const note=f.note('数学')
  const read=fs.readFileSync
  let count=0
  t.mock.method(fs,'readFileSync',function(file,...args){
    if(file===note)count++
    return read.call(this,file,...args)
  })
  const calls=[]
  const reader=courseCatalog((ws,payload,signal)=>{
    calls.push(!!payload.verifyNotes)
    return f.call('list',payload,signal)
  },{},'DSHLearn')
  const signal=new AbortController().signal
  await reader([],signal)
  assert.ok(count>0)
  count=0
  await reader(undefined,signal)
  assert.equal(count,0)
  await reader(Array.from({length:251},(_,i)=>String(i)),signal)
  assert.equal(count,1)
  assert.deepEqual(calls,[true,false,true,false])
})

test('a restored v1 database invalidates hot file signatures even if neither file changed',async t=>{
  const f=library(t)
  f.note('物理')
  const first=await f.list()
  const db=f.database()
  try{
    const body=JSON.parse(db.prepare("SELECT body FROM source WHERE channel='notes'").get().body)
    delete body.noteFiles
    body.rows[0].text='早期记录'
    db.prepare("UPDATE source SET hash='legacy',body=?").run(JSON.stringify(body))
  }finally{db.close()}
  assert.equal(f.read('物理').rows[0].text,'早期记录')
  const updated=await f.list()
  assert.deepEqual(updated.failures,[])
  assert.equal(updated.courses[0].id,first.courses[0].id)
  assert.equal(f.read('物理').rows[0].text,'物理')
})

test('a failed notebook or native source rolls back only its own savepoint and is retried',async t=>{
  const f=library(t)
  for(const id of ['甲','乙'])f.note(id)
  for(const id of ['丙','丁'])f.lesson(id)
  f.book(b=>b.list())
  const db=f.database()
  try{
    db.exec("CREATE TRIGGER reject_item BEFORE INSERT ON source WHEN EXISTS(SELECT 1 FROM course WHERE id=NEW.course AND title IN ('乙','丁')) BEGIN SELECT RAISE(ABORT,'fixture'); END")
    const partial=await f.list(['丙','丁'])
    assert.deepEqual(new Set(partial.courses.map(c=>c.title)),new Set(['甲','丙']))
    assert.deepEqual(partial.retryIds,['丁'])
    assert.deepEqual(partial.failures,[{kind:'notes',retryable:true},{kind:'session',id:'丁',retryable:true}])
    for(const table of ['course','source','alias'])assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,2)
    db.exec('DROP TRIGGER reject_item')
    const recovered=await f.list()
    assert.deepEqual(recovered.failures,[])
    assert.equal(recovered.courses.length,4)
    assert.deepEqual(await f.list(),recovered)
  }finally{db.close()}
})

test('a locked equal-revision update never confirms other edits or advances a notebook stamp',async t=>{
  const f=library(t)
  const a=f.lesson('甲'),b=f.lesson('乙')
  f.note('丙')
  const first=await f.list(['甲','乙'])
  a[1].data.message.content='修改甲'
  b[1].data.message.content='修改乙'
  f.note('丙','修改丙')
  const db=f.database()
  try{
    db.exec('BEGIN IMMEDIATE')
    const pending=await f.list(['甲','乙'])
    assert.deepEqual(pending.courses,first.courses)
    assert.deepEqual(pending.retryIds,['甲','乙'])
    assert.ok(pending.failures.some(f=>f.kind==='notes'))
  }finally{db.close()}
  const recovered=await f.list()
  assert.deepEqual(recovered.failures,[])
  for(const title of ['甲','乙','丙'])assert.equal(f.read(title).rows.at(-1).text,'修改'+title)
})

test('an abort during metadata I/O stops publication and leaves the scope reusable',async t=>{
  const f=library(t)
  f.note('甲')
  const gate=new AbortController()
  const stat=io.lstat
  t.mock.method(io,'lstat',async(...args)=>{
    const result=await stat(...args)
    gate.abort(Error('cancelled'))
    return result
  },{times:1})
  await assert.rejects(f.list([],gate.signal),/cancelled/u)
  assert.equal(f.book(b=>b.list().length),0)
  assert.equal((await f.list()).courses.length,1)
  await assert.rejects(f.list([],gate.signal),/cancelled/u)
})

test('cancellation between bounded batches keeps only fully committed books and supports retry',async t=>{
  const f=library(t)
  for(let i=0;i<19;i++)f.note('数学'+i)
  const gate=new AbortController()
  // Metadata runs on the I/O pool. The second probe of a directory occurs
  // only after the worker has committed that group and returned its stamps.
  const stat=io.lstat,seen=new Set()
  t.mock.method(io,'lstat',async(file,...args)=>{
    const value=await stat(file,...args)
    if(value.isDirectory()){
      if(seen.has(file))gate.abort(Error('stop after this group'))
      seen.add(file)
    }
    return value
  })
  const read=fs.readFileSync
  let mainReads=0
  t.mock.method(fs,'readFileSync',function(file,...args){
    if(typeof file==='string' && file.endsWith('课堂笔记.md'))mainReads++
    return read.call(this,file,...args)
  })
  await assert.rejects(f.list([],gate.signal),/stop after this group/u)
  const initial=f.book(b=>b.list())
  assert.ok(initial.length>0&&initial.length<=8)
  const all=await f.list()
  assert.equal(all.courses.length,19)
  assert.equal(mainReads,0,'large imports must not read Markdown on the host thread')
  assert.ok(initial.every(old=>all.courses.some(row=>row.id===old.id&&row.version===old.version)))
  const sizes=[1,2,600000,420000,340000,5,...Array(9).fill(1)]
  const batches=[...noteBatches(sizes.map(bytes=>({bytes})))]
  assert.ok(batches.every(batch=>batch.length<=8&&(batch.length===1||batch.reduce((sum,x)=>sum+x.bytes,0)<=524288)))
  assert.deepEqual(batches.flat().map(x=>x.bytes),sizes)
})

test('a changed workspace during enumeration cannot publish stale paths',async t=>{
  const f=library(t)
  f.note('化学')
  const read=io.readdir
  t.mock.method(io,'readdir',async(...args)=>{
    const result=await read(...args)
    f.ws.path=path.dirname(f.root)
    return result
  },{times:1})
  await assert.rejects(f.list(),/工作区/u)
  assert.deepEqual(f.book(b=>b.list()),[])
  f.ws.path=f.root
  assert.equal((await f.list()).courses.length,1)
})
