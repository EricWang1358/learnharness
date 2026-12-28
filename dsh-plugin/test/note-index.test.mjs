import assert from 'node:assert/strict'
import fs from 'node:fs'
import io from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {notesFile,progressFile} from '../src/course-files.js'
import {createSync} from '../sync/host.mjs'
import {noteSource,withBook,workspaceKey} from '../sync/store.mjs'

const math='DSHLearn/数学',history='DSHLearn/历史'
const progress=value=>'<!-- learnharness:course:v1 -->\n### 学习进度\n'+value
const write=(file,text)=>{
  fs.writeFileSync(file,text)
  fs.utimesSync(file,1700000000,1700000000)
}
function fixture(t){
  const temp=fs.realpathSync.native(os.tmpdir())
  const home=fs.mkdtempSync(path.join(temp,'lh-note-index-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),temp)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const base=path.join(home,'book')
  const ws={id:'a',path:path.join(home,'work'),sessionIds:[]}
  fs.mkdirSync(ws.path)
  const api=createSync({workspaceRegistry:{get:id=>id===ws.id?ws:undefined}},base)
  const pair=(directory,text='原文')=>{
    const folder=path.join(ws.path,directory)
    fs.mkdirSync(folder,{recursive:true})
    const note=path.join(folder,notesFile),status=path.join(folder,progressFile)
    write(note,text)
    write(status,progress('原始'))
    return {folder,note,status}
  }
  // Make even coarse timestamps eligible for caching without sleeping.
  const now=Date.now
  const clock=t.mock.method(Date,'now',()=>now()+10000)
  const reads=[]
  const read=fs.readFileSync
  t.mock.method(fs,'readFileSync',function(file,...args){
    if(typeof file==='string' && [notesFile,progressFile].includes(path.basename(file)))reads.push(file)
    return read.call(this,file,...args)
  })
  const poll=async(failures=0,output='DSHLearn')=>{
    reads.length=0
    const result=await api.request({action:'list',workspaceId:ws.id,workspacePath:ws.path,
      output,sessionIds:[],diagnostics:true})
    assert.deepEqual(result.failures,Array.from({length:failures},()=>({kind:'notes',retryable:true})))
    assert.deepEqual(result.retryIds,[])
    return result.courses
  }
  // A host view would heal missing list updates, so inspect the book directly.
  const saved=directory=>withBook(ws.path,b=>b.view(b.byPath(directory)),base)
  const open=(directory,version)=>api.request({action:'view',workspaceId:ws.id,workspacePath:ws.path,directory,version})
  return {home,base,ws,clock,reads,pair,poll,saved,open}
}

test('hot polls read zero Markdown bodies and an equal-size equal-mtime edit rechecks only that pair',async t=>{
  const f=fixture(t)
  const {note,status}=f.pair(math)
  f.pair(history)
  const first=await f.poll()
  assert.equal(first.length,2)
  assert.ok(f.reads.length>=4)
  assert.deepEqual(await f.poll(),first)
  assert.deepEqual(f.reads,[])
  const before=f.saved(history)
  for(const [file,text] of [[note,'新文'],[status,progress('更新')]]){
    const old=fs.lstatSync(file,{bigint:true})
    write(file,text)
    // The clock mock ages the observation, not the actual filesystem.
    // If both writes landed on a single tick, advance that tick first.
    let changed=fs.lstatSync(file,{bigint:true})
    if(changed.ctimeNs===old.ctimeNs){
      await delay(old.ctimeNs%1000000000n===0n?2100:50)
      write(file,text)
      changed=fs.lstatSync(file,{bigint:true})
    }
    assert.notEqual(changed.ctimeNs,old.ctimeNs)
    for(const key of ['ino','size','mtimeNs'])assert.equal(changed[key],old[key])
    await f.poll()
    assert.deepEqual(new Set(f.reads),new Set([note,status]))
    assert.deepEqual(f.saved(history),before)
    await f.poll()
    assert.deepEqual(f.reads,[])
  }
  const lesson=f.saved(math)
  assert.equal(lesson.rows[0].text,'新文')
  assert.equal(lesson.progress,'更新')
  assert.deepEqual(lesson.noteRecovery,{note:'same',progress:'same'})
})

test('an observation in the current filesystem tick cannot become a hit until reverified',async t=>{
  const f=fixture(t)
  const {note,status}=f.pair(math)
  const current=Number(fs.statSync(note,{bigint:true}).ctimeMs)
  f.clock.mock.mockImplementation(()=>current)
  await f.poll()
  f.clock.mock.mockImplementation(()=>current+10000)
  await f.poll()
  assert.deepEqual(new Set(f.reads),new Set([note,status]))
  await f.poll()
  assert.deepEqual(f.reads,[])
})

test('atomic replacement and loss of either file never mix stale and current content',async t=>{
  const f=fixture(t)
  const {note,status}=f.pair(math)
  f.pair(history)
  await f.poll()
  const replacement=path.join(f.home,'replacement')
  write(replacement,'替换')
  fs.renameSync(replacement,note)
  await f.poll()
  const saved=f.saved(math)
  assert.equal(saved.rows[0].text,'替换')
  assert.equal(saved.noteRecovery.note,'same')
  fs.unlinkSync(status)
  write(note,'另版')
  await f.poll(1)
  assert.deepEqual(f.saved(math),saved)
  fs.unlinkSync(note)
  await f.poll(1)
  assert.deepEqual(f.reads,[])
  write(status,progress('恢复'))
  await f.poll(1)
  assert.deepEqual(f.saved(math),saved)
  write(note,'另版')
  await f.poll()
  const recovered=f.saved(math)
  assert.equal(recovered.id,saved.id)
  assert.equal(recovered.rows[0].text,'另版')
  assert.equal(recovered.progress,'恢复')
  assert.deepEqual(new Set(f.reads),new Set([note,status]))
})

test('a folder move, an absent output and a failed enumeration preserve prior data until recovery',async t=>{
  const f=fixture(t)
  const {folder}=f.pair(math)
  await f.poll()
  const original=f.saved(math)
  fs.renameSync(folder,path.join(f.ws.path,history))
  assert.equal((await f.poll(1)).length,2)
  const moved=f.saved(history)
  assert.notEqual(moved.id,original.id)
  assert.equal(moved.rows[0].text,'原文')
  assert.deepEqual(f.saved(math),original)
  const {note}=f.pair(math,'重建')
  const restored=await f.poll()
  assert.equal(f.saved(math).id,original.id)
  assert.equal(f.saved(math).rows[0].text,'重建')
  const output=path.dirname(folder),hidden=path.join(f.home,'offline')
  fs.renameSync(output,hidden)
  assert.deepEqual(await f.poll(2),restored)
  fs.renameSync(hidden,output)
  write(note,'更正')
  const readdir=io.readdir
  const unavailable=t.mock.method(io,'readdir',async(dir,...args)=>{
    if(dir===output)throw Object.assign(Error('private path'),{code:'EACCES'})
    return readdir(dir,...args)
  })
  assert.deepEqual(await f.poll(1),restored)
  unavailable.mock.restore()
  await f.poll()
  assert.equal(f.saved(math).rows[0].text,'更正')
  assert.equal(f.saved(math).id,original.id)
})

test('a registered rename keeps the last snapshot until migration, then ignores reuse of its historical alias',async t=>{
  const f=fixture(t)
  const original=f.pair(math,'原课')
  await f.poll()
  const {id}=f.saved(math)
  function archived(){
    const db=new DatabaseSync(path.join(f.base,workspaceKey(f.ws.path)+'.sqlite'),{readOnly:true})
    try{
      return db.prepare("SELECT * FROM source WHERE id=? AND channel='notes'").get(noteSource(math))
    }finally{db.close()}
  }
  const prior=archived()
  assert.equal(prior.course,id)
  const renamed='DSHLearn/高等数学'
  withBook(f.ws.path,b=>b.publish({channel:'desktop',source:'c'.repeat(64),directory:renamed,title:'高等数学',
    updated:10,revision:10,rows:[],attempts:[],mastery:[]},id),f.base)
  // The host can confirm its new name before the files follow it.
  await f.poll()
  const fallback=f.saved(renamed)
  assert.equal(fallback.id,id)
  assert.deepEqual(fallback.rows.map(r=>r.text),['原课'])
  assert.equal(fallback.progress,'原始')

  const destination=path.join(f.ws.path,renamed)
  fs.renameSync(original.folder,destination)
  await f.poll()
  assert.deepEqual(f.saved(renamed).rows.map(r=>r.text),['原课'])
  write(path.join(destination,notesFile),'迁移后的笔记')
  write(path.join(destination,progressFile),progress('迁移后的进度'))
  await f.poll()
  const current=f.saved(renamed)
  assert.deepEqual(current.rows.map(r=>r.text),['迁移后的笔记'])
  assert.equal(current.progress,'迁移后的进度')

  const other=f.pair(math,'无关新课')
  write(other.status,progress('无关进度'))
  fs.utimesSync(other.status,1800000000,1800000000)
  const list=await f.poll()
  assert.deepEqual(list.map(c=>c.directory),[renamed])
  assert.deepEqual(f.saved(renamed),current)
  assert.deepEqual(archived(),prior)
  await f.poll()
  assert.deepEqual(f.reads,[])
})

test('a managed notebook arriving before its progress after a move keeps the last complete pair',async t=>{
  const f=fixture(t)
  f.pair(math,'旧版')
  await f.poll()
  const {id}=f.saved(math)
  withBook(f.ws.path,b=>b.publish({channel:'desktop',source:'b'.repeat(64),directory:history,title:'历史',
    updated:1,revision:1,rows:[],attempts:[],mastery:[]},id),f.base)
  const prior=f.saved(history)
  const {status}=f.pair(history,'<!-- DSHLearn:begin -->迁移版<!-- DSHLearn:end -->')
  fs.unlinkSync(status)
  for(let i=0;i<2;i++){
    await f.poll(1)
    assert.deepEqual(f.saved(history),prior)
  }
  write(status,progress('新进度'))
  await f.poll()
  const after=f.saved(history)
  assert.equal(after.id,id)
  assert.deepEqual(after.rows.map(r=>r.text),['迁移版'])
  assert.equal(after.progress,'新进度')
})

test('the registered destination of a paired course can recover on direct reopen without a prior list',async t=>{
  const f=fixture(t)
  f.pair(math)
  await f.poll()
  const {id}=f.saved(math)
  withBook(f.ws.path,b=>b.publish({channel:'desktop',source:'b'.repeat(64),directory:history,title:'历史',
    updated:1,revision:1,rows:[],attempts:[],mastery:[]},id),f.base)
  const prior=f.saved(history)
  const {status}=f.pair(history,'迁移版')
  fs.unlinkSync(status)
  await f.poll(1)
  const partial=await f.open(history,prior.version)
  assert.equal(partial.notesUnavailable,true)
  assert.deepEqual(partial.rows,prior.rows)
  assert.equal(partial.progress,prior.progress)
  write(status,progress('恢复成功'))
  const restored=await f.open(history,prior.version)
  assert.equal(restored.id,id)
  assert.equal(restored.progress,'恢复成功')
  assert.deepEqual(restored.rows.map(r=>r.text),['迁移版'])
  assert.deepEqual(await f.open(history,restored.version),{unchanged:true})
})

test('copying the same progress into a renamed folder cannot displace fresher desktop evidence',async t=>{
  const f=fixture(t)
  f.pair(math)
  await f.poll()
  const {id}=f.saved(math)
  const updated=1750000000000
  withBook(f.ws.path,b=>b.publish({channel:'desktop',source:'b'.repeat(64),directory:history,title:'历史',
    updated,revision:1,rows:[],attempts:[],mastery:[],progress:'桌面新进度',progressTime:updated},id),f.base)
  const {note,status}=f.pair(history)
  for(const file of [note,status])fs.utimesSync(file,1800000000,1800000000)
  await f.poll()
  assert.equal(f.saved(history).progress,'桌面新进度')
  assert.equal(f.saved(history).rows[0].time,1700000000000)
  write(status,progress('主动更改'))
  fs.utimesSync(status,1800000001,1800000001)
  await f.poll()
  assert.equal(f.saved(history).progress,'主动更改')
})

test('a retired alias without a prior notebook is rechecked immediately when it becomes current again',async t=>{
  const f=fixture(t)
  const move=(directory,revision,id)=>withBook(f.ws.path,b=>b.publish({
    source:'a'.repeat(64),channel:'desktop',directory,title:directory.split('/').at(-1),updated:revision,revision,
    rows:[],attempts:[],mastery:[],
  },id),f.base)
  const id=move(math,1)
  move(history,2,id)
  f.pair(math,'已迁入')
  await f.poll()
  assert.deepEqual(f.reads,[])
  assert.deepEqual(f.saved(history).rows,[])
  move(math,3,id)
  await f.poll()
  assert.deepEqual(f.saved(math).rows.map(r=>r.text),['已迁入'])
  await f.poll()
  assert.deepEqual(f.reads,[])
})

test('a second registered move keeps the last verified notebook even when it came from an older backup',async t=>{
  const f=fixture(t)
  f.pair(math,'第一版')
  await f.poll()
  const {id}=f.saved(math)
  const move=(directory,revision)=>withBook(f.ws.path,b=>b.publish({
    source:'d'.repeat(64),channel:'desktop',directory,title:directory.split('/').at(-1),updated:revision,revision,
    rows:[],attempts:[],mastery:[],
  },id),f.base)
  const second='DSHLearn/数学基础',third='DSHLearn/基础数学'
  move(second,1)
  const backup=f.pair(second,'第二版')
  write(backup.status,progress('恢复进度'))
  for(const file of [backup.note,backup.status])fs.utimesSync(file,1600000000,1600000000)
  await f.poll()
  const verified=f.saved(second)
  assert.equal(verified.progress,'恢复进度')
  assert.deepEqual(verified.rows.map(r=>r.text),['第二版'])
  move(third,2)
  await f.poll()
  const moving=f.saved(third)
  assert.equal(moving.id,id)
  assert.equal(moving.directory,third)
  assert.equal(moving.progress,verified.progress)
  assert.deepEqual(moving.rows,verified.rows)
  move(math,3)
  await f.poll()
  assert.equal(f.saved(math).progress,'原始')
  move(third,4)
  await f.poll()
  assert.equal(f.saved(third).progress,'原始','a verified old path may have identical bytes but is now the last binding')
})

test('new and standalone courses are discovered with separate caches per root, workspace and nested output',async t=>{
  const f=fixture(t)
  const other='课程/课外',directory=other+'/数学'
  assert.deepEqual(await f.poll(0,other),[])
  const {note,status}=f.pair(math)
  const extra=f.pair(directory,'课外')
  await f.poll()
  assert.deepEqual(new Set(f.reads),new Set([note,status]))
  const first=await f.poll(0,other)
  assert.deepEqual(first.map(c=>c.directory),[directory])
  assert.deepEqual(new Set(f.reads),new Set([extra.note,extra.status]))
  const oldRoot=f.ws.path
  f.ws.id='b'
  assert.deepEqual(await f.poll(0,other),first)
  assert.deepEqual(new Set(f.reads),new Set([extra.note,extra.status]))
  f.ws.path=path.join(f.home,'second')
  f.pair(directory,'第二')
  const second=await f.poll(0,other)
  assert.notEqual(second[0].id,first[0].id)
  assert.equal(f.saved(directory).rows[0].text,'第二')
  f.ws.path=oldRoot
  assert.deepEqual(await f.poll(0,other),first)
  assert.deepEqual(f.reads,[])
  assert.equal(f.saved(directory).rows[0].text,'课外')
  const loose=path.join(oldRoot,other,'随笔')
  fs.mkdirSync(loose)
  const file=path.join(loose,notesFile)
  write(file,'普通笔记')
  assert.deepEqual(await f.poll(0,other),first)
  write(file,'<!-- DSHLearn:begin -->独立课堂<!-- DSHLearn:end -->')
  assert.equal((await f.poll(0,other)).length,2)
  assert.equal(f.saved(other+'/随笔').rows[0].text,'独立课堂')
})

for(const type of ['hardlink','symlink','directory link']){
  test('a '+type+' cannot replace a registered pair or become a cached hit',async t=>{
    const f=fixture(t)
    const {note,folder}=f.pair(math)
    await f.poll()
    const first=f.saved(math)
    const outside=path.join(f.home,'outside')
    fs.mkdirSync(outside)
    const target=path.join(outside,notesFile)
    write(target,'外部')
    write(path.join(outside,progressFile),progress('外部'))
    const linked=type==='directory link'?folder:note
    const original=path.join(f.home,'original')
    fs.renameSync(linked,original)
    try{
      if(type==='hardlink')fs.linkSync(target,note)
      else if(type==='symlink')fs.symlinkSync(target,note,'file')
      else fs.symlinkSync(outside,folder,process.platform==='win32'?'junction':'dir')
    }catch(error){
      if(['EPERM','EACCES','ENOTSUP','ENOSYS'].includes(error.code))return t.skip(type+' unavailable on this filesystem')
      throw error
    }
    for(let i=0;i<2;i++){
      await f.poll(1)
      assert.deepEqual(f.reads,[])
      assert.deepEqual(f.saved(math),first)
    }
    fs.unlinkSync(linked)
    fs.renameSync(original,linked)
    await f.poll()
    assert.ok(f.reads.includes(note))
    assert.deepEqual(f.saved(math),first)
  })
}
