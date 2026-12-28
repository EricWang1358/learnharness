import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {scanNotes,withBook,workspaceKey} from '../sync/store.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {teacherContext} from '../sync/context.mjs'
import {createSync} from '../sync/host.mjs'

const directory='DSHLearn/数学'
const marker='<!-- learnharness:course:v1 -->\n'
const sections=(plan,progress)=>'### 学习计划\n- [ ] '+plan+'\n### 学习进度\n'+progress
const noteOf=history=>history.rows.find(row=>row.tag==='note').text
const write=(file,text,time)=>{
  fs.writeFileSync(file,text)
  fs.utimesSync(file,time,time)
}
function fixture(t){
  const temp=fs.realpathSync.native(os.tmpdir())
  const folder=fs.mkdtempSync(path.join(temp,'notes-recovery-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(folder)),temp)
    fs.rmSync(folder,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(folder,'work'),base=path.join(folder,'private')
  const course=path.join(root,directory)
  fs.mkdirSync(course,{recursive:true})
  const note=path.join(course,'课堂笔记.md'),progress=path.join(course,'学习进度.md')
  const putNote=(text,time)=>write(note,text,time)
  const putProgress=(plan,status,time)=>write(progress,marker+sections(plan,status),time)
  putNote('原笔记',10)
  putProgress('原计划','原进度',20)
  const book=fn=>withBook(root,fn,base)
  const scan=()=>scanNotes(root)[0]
  const publish=(snapshot=scan())=>book(db=>db.publish(snapshot))
  const read=()=>book(db=>db.view(db.byPath(directory)))
  return {root,course,note,progress,dbFile:path.join(base,workspaceKey(root)+'.sqlite'),putNote,putProgress,scan,publish,read,book}
}

test('A verified older restore, equal-time edit and later edit each replace only the changed file and survive reopen',t=>{
  const f=fixture(t)
  const id=f.publish()
  const first=f.read()
  assert.equal(first.noteRecovery,undefined)
  f.putProgress('还原计划','还原进度',5)
  const bytes=fs.readFileSync(f.progress),mtime=fs.statSync(f.progress).mtimeMs
  assert.equal(f.publish(),id)
  const restored=f.read()
  assert.equal(restored.progress,'还原进度')
  assert.equal(restored.plan.nodes[0].title,'还原计划')
  assert.equal(noteOf(restored),'原笔记')
  assert.notEqual(restored.version,first.version)
  assert.deepEqual(restored.noteRecovery,{progress:'older'})
  assert.deepEqual(fs.readFileSync(f.progress),bytes)
  assert.equal(fs.statSync(f.progress).mtimeMs,mtime)
  assert.doesNotMatch(JSON.stringify(restored),/noteFiles|"hash"/u)
  assert.doesNotMatch(teacherContext(restored),/noteRecovery|noteFiles/u)
  f.publish()
  assert.deepEqual(f.read(),restored)
  f.putNote('另一笔记',10)
  f.publish()
  assert.deepEqual(f.read().noteRecovery,{note:'same',progress:'older'})
  assert.equal(noteOf(f.read()),'另一笔记')
  f.putProgress('还原计划','同时改过的进度',5)
  f.publish()
  assert.deepEqual(f.read().noteRecovery,{note:'same',progress:'same'})
  assert.equal(f.read().progress,'同时改过的进度')
  f.putNote('还原笔记',1)
  f.publish()
  assert.equal(noteOf(f.read()),'还原笔记')
  assert.deepEqual(f.read().noteRecovery,{note:'older',progress:'same'})
  f.putProgress('新计划','新进度',21)
  f.publish()
  assert.deepEqual(f.read().noteRecovery,{note:'older'})
  f.putNote('新笔记',22)
  f.publish()
  assert.equal(f.read().noteRecovery,undefined)
  assert.equal(f.read().progress,'新进度')
  assert.equal(noteOf(f.read()),'新笔记')
})

test('Reordered writers recheck both physical files even if the delayed scan has higher or identical timestamps',t=>{
  const f=fixture(t)
  const early=f.scan()
  f.putProgress('恢复版本','恢复版本',5)
  f.putNote('新内容',3)
  f.publish()
  const current=f.read()
  f.publish(early)
  assert.deepEqual(f.read(),current)
  const delayed=f.scan()
  f.putNote('改内容',3)
  f.putProgress('恢复版本','新新版本',5)
  f.publish()
  const newer=f.read()
  f.publish(delayed)
  assert.deepEqual(f.read(),newer)
  assert.equal(noteOf(f.read()),'改内容')
  assert.equal(f.read().progress,'新新版本')
  fs.unlinkSync(f.progress)
  assert.throws(()=>f.publish(early))
  assert.deepEqual(f.read(),newer)
})

test('a direct reopen checks only the registered pair before reporting unchanged and survives a partial restore',async t=>{
  const f=fixture(t)
  f.putNote('<!-- DSHLearn:begin -->\n笔记\n<!-- DSHLearn:end -->',10)
  const first=f.publish()
  const before=f.read()
  const ws={id:'ws',path:f.root,sessionIds:[]}
  const api=createSync({workspaceRegistry:{get:()=>ws}},path.dirname(f.dbFile))
  const view=version=>api.request({action:'view',workspaceId:ws.id,workspacePath:f.root,directory,version})
  assert.deepEqual(await view(before.version),{unchanged:true})
  fs.unlinkSync(f.progress)
  const interrupted=await view(before.version)
  assert.equal(interrupted.notesUnavailable,true)
  assert.equal(interrupted.progress,before.progress)
  assert.equal(interrupted.version,before.version)
  f.putProgress('恢复计划','恢复进度',3)
  const recovered=await view(before.version)
  assert.equal(recovered.id,first)
  assert.equal(recovered.notesUnavailable,undefined)
  assert.deepEqual(recovered.noteRecovery,{progress:'older'})
  assert.equal(recovered.progress,'恢复进度')
  assert.deepEqual(await view(recovered.version),{unchanged:true})
})

test('A managed notebook without a progress file can be restored. Idle scans do not contend with another writer',t=>{
  const f=fixture(t)
  fs.unlinkSync(f.progress)
  const managed=text=>'<!-- DSHLearn:begin -->\n'+text+'\n<!-- DSHLearn:end -->'
  f.putNote(managed('上次笔记'),30)
  const id=f.publish()
  const unchanged=f.scan()
  const db=new DatabaseSync(f.dbFile)
  try {
    db.exec('BEGIN IMMEDIATE')
    assert.equal(f.publish(unchanged),id)
    db.exec('ROLLBACK')
  }finally {db.close()}
  f.putNote(managed('恢复笔记'),10)
  f.publish()
  assert.equal(noteOf(f.read()),'恢复笔记')
  assert.deepEqual(f.read().noteRecovery,{note:'older'})
  assert.equal(f.read().progress,undefined)
})

test('One file can change again between scan and publish. Only the freshly verified pair reaches the book',t=>{
  const f=fixture(t)
  f.publish()
  f.putProgress('第一版计划','第一版进度',40)
  const pending=f.scan()
  f.putProgress('第二版计划','第二版进度',5)
  f.putNote('第二版笔记',1)
  f.publish(pending)
  const result=f.read()
  assert.equal(noteOf(result),'第二版笔记')
  assert.equal(result.plan.nodes[0].title,'第二版计划')
  assert.equal(result.progress,'第二版进度')
  assert.deepEqual(result.noteRecovery,{note:'older',progress:'older'})
})

test('An old file cannot outrank fresher classroom evidence and touching either file does not promote it',t=>{
  const f=fixture(t)
  f.publish()
  const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："练习"'
  const snap=lessonProjection('s',[
    {seq:0,time:14000,type:'user/message',data:{source:{kind:'user'},content:start}},
    {seq:1,time:15000,type:'assistant/message',data:{message:{content:sections('课堂计划','课堂进度')}}},
  ])
  f.publish(snap)
  assert.equal(f.read().progress,'原进度')
  f.putProgress('原计划','备份进度',4)
  f.publish()
  const recovered=f.read()
  assert.equal(recovered.progress,'课堂进度')
  assert.equal(recovered.plan.nodes[0].title,'原计划','the unchanged plan keeps its actual evidence time')
  assert.deepEqual(recovered.noteRecovery,{progress:'older'})
  fs.utimesSync(f.progress,50,50)
  fs.utimesSync(f.note,60,60)
  f.publish()
  assert.deepEqual(f.read(),recovered)
  f.putProgress('原计划','本日进度',30)
  f.publish()
  assert.equal(f.read().progress,'本日进度')
  assert.equal(f.read().noteRecovery,undefined)
})

test('Old v1 note snapshots without per-file metadata accept a confirmed backup in place',t=>{
  const f=fixture(t)
  const id=f.publish()
  const db=new DatabaseSync(f.dbFile)
  try {
    const old=JSON.parse(db.prepare("SELECT body FROM source WHERE channel='notes'").get().body)
    delete old.noteFiles
    delete old.planTime
    delete old.progressTime
    old.progress=sections('原计划','原进度')
    db.prepare("UPDATE source SET body=?,hash='legacy' WHERE channel='notes'").run(JSON.stringify(old))
  }finally{db.close()}
  f.putProgress('旧计划','旧进度',8)
  assert.equal(f.publish(),id)
  assert.equal(f.read().progress,'旧进度')
  assert.deepEqual(f.read().noteRecovery,{progress:'older'})
})

test('Per-course scan failures are anonymous, isolated and do not count unrelated directories',t=>{
  const f=fixture(t)
  const folder=name=>{const target=path.join(f.root,'DSHLearn',name);fs.mkdirSync(target);return target}
  folder('空目录')
  fs.writeFileSync(path.join(folder('未纳管'),'课堂笔记.md'),'普通随笔')
  fs.writeFileSync(path.join(folder('缺笔记'),'学习进度.md'),marker+'学习内容')
  fs.writeFileSync(path.join(folder('异常'),'课堂笔记.md'),Buffer.from([0xff]))
  const errors=[]
  const scans=scanNotes(f.root,'DSHLearn',(...args)=>errors.push(args))
  assert.deepEqual(errors,[[],[]])
  assert.deepEqual(scans.map(row=>row.directory),[directory])
})

test('a missing progress file is reported only for the registered notebook, even after a host restart',async t=>{
  const f=fixture(t)
  const ws={id:'ws',path:f.root,sessionIds:[]}
  const request=(action='list')=>createSync({workspaceRegistry:{get:()=>ws}},path.dirname(f.dbFile))
    .request({workspaceId:ws.id,workspacePath:f.root,directory,action,diagnostics:true})
  const original=await request()
  assert.equal(original.courses.length,1)
  const unrelated=path.join(f.root,'DSHLearn','随笔')
  fs.mkdirSync(unrelated)
  fs.writeFileSync(path.join(unrelated,'课堂笔记.md'),'普通笔记')
  fs.unlinkSync(f.progress)
  const partial=await request()
  assert.deepEqual(partial.courses,original.courses)
  assert.deepEqual(partial.failures,[{kind:'notes',retryable:true}])
  assert.deepEqual(partial.retryIds,[])
  assert.equal((await request('view')).notesUnavailable,true)
  f.putProgress('恢复计划','恢复进度',4)
  assert.deepEqual((await request()).failures,[])
  assert.equal(f.read().progress,'恢复进度')

  // A desktop rename keeps the old directory as a historical alias.
  const id=original.courses[0].id
  const renamed='DSHLearn/新数学'
  f.book(book=>book.publish({channel:'desktop',source:'a'.repeat(64),directory:renamed,title:'新数学',
    updated:50,revision:50,rows:[],attempts:[],mastery:[]},id))
  fs.renameSync(f.course,path.join(f.root,renamed))
  fs.mkdirSync(f.course)
  fs.writeFileSync(f.note,'旧目录下的普通笔记')
  assert.deepEqual((await request()).failures,[])
  assert.equal((await request('view')).notesUnavailable,undefined)
})
