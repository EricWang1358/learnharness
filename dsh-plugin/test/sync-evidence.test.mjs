import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {lessonProjection} from '../sync/plugin.mjs'
import {scanNotes,withBook,workspaceKey} from '../sync/store.mjs'
import {teacherContext} from '../sync/context.mjs'
import {createSync} from '../sync/host.mjs'

const opening='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："微积分"'
const user=(seq,time,text)=>({seq,time,type:'user/message',data:{source:{kind:'user'},content:text}})
const teacher=(seq,time,text,interrupted=false)=>({seq,time,type:'assistant/message',data:{message:{content:text},interrupted}})
const plan=name=>'### 学习计划\n- [ ] '+name
const progress=name=>'### 学习进度\n当前学习'+name
const both=name=>plan(name)+'\n'+progress(name)
const first=[user(0,100,opening),teacher(1,101,both('极限'))]
const second=[user(0,200,opening),teacher(1,201,both('导数'))]
const idle=[...first,user(2,300,'慢一点好吗？'),teacher(3,301,'好的。')]

function fixture(t) {
  const tmp=fs.realpathSync.native(os.tmpdir())
  const folder=fs.mkdtempSync(path.join(tmp,'sync-evidence-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(folder)),tmp)
    fs.rmSync(folder,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(folder,'work'),base=path.join(folder,'book')
  fs.mkdirSync(root)
  return {root,base,dbFile:path.join(base,workspaceKey(root)+'.sqlite'),book:fn=>withBook(root,fn,base)}
}

function expect(history,topic,status) {
  assert.equal(history.plan.nodes[0].title,topic)
  assert.equal(history.progress,'当前学习'+status)
  const context=JSON.parse(teacherContext(history).split('\n').at(-1))
  assert.equal(context.计划[0][1],topic)
  assert.equal(context.进度,'当前学习'+status)
}

test('Idle chat cannot supersede newer evidence. Each field advances independently across reopen and reverse publication',t=>{
  const {book}=fixture(t)
  const id=book(b=>b.publish(lessonProjection('B',second)))
  const snap=lessonProjection('A',idle)
  book(b=>b.publish(snap))
  expect(book(b=>b.view(id)),'导数','导数')
  assert.equal(snap.planTime,101)
  assert.equal(snap.progressTime,101)
  assert.equal(book(b=>b.view(id).updated),301,'the activity clock is separate')
  const onlyPlan=[...idle,teacher(4,400,plan('积分'))]
  book(b=>b.publish(lessonProjection('A',onlyPlan)))
  expect(book(b=>b.view(id)),'积分','导数')
  const onlyProgress=[...second,teacher(2,450,progress('偏导'))]
  book(b=>b.publish(lessonProjection('B',onlyProgress)))
  expect(book(b=>b.view(id)),'积分','偏导')
  // The progress value ends where it started, but two explicit updates have
  // occurred between syncs. Do not deduplicate it against A's old snapshot.
  book(b=>b.publish(lessonProjection('A',[...onlyPlan,teacher(5,480,progress('中间状态')),teacher(6,500,both('极限'))])))
  expect(book(b=>b.view(id)),'极限','极限')
  book(b=>b.publish(snap))
  expect(book(b=>b.view(id)),'极限','极限')
  expect(book(b=>b.view(id,snap.source)),'极限','极限')
})

test('Opening the newest session never injects older fields into its teacher context or duplicates its own rows',async t=>{
  const {root,base,book}=fixture(t)
  const ws={id:'w',path:root,sessionIds:['A','B']}
  const session={header:{id:'B',cwd:root},readEvents:async()=>second}
  const api=createSync({workspaceRegistry:{list:()=>[ws],get:()=>ws,archivedSessionIds:[]},
    get:()=>({get:()=>session})},base)
  const b=lessonProjection('B',second)
  const id=book(db=>db.publish(b))
  assert.equal(teacherContext(book(db=>db.view(id,b.source))),'')
  book(db=>db.publish(lessonProjection('A',idle)))
  const view=await api.request({action:'view',workspaceId:'w',workspacePath:root,directory:b.directory,sessionId:'B'})
  expect(view,'导数','导数')
  assert.deepEqual(view.rows.map(r=>r.time),[100,101,300,301])
  const decision={kind:'accept',messages:[user(2,400,'继续。').data]}
  const result=await api.before({agent:{session},signal:new AbortController().signal},async()=>decision)
  const context=JSON.parse(result.messages.at(-1).content[0].text.split('\n').at(-1))
  assert.equal(context.进度,'当前学习导数')
  assert.equal(context.计划[0][1],'导数')
})

test('Equal times use committed row order within one source and stable source order across sources',t=>{
  const a=lessonProjection('A',[...first,teacher(2,101,both('连续')),teacher(3,500,both('未完成'),true)])
  const b=lessonProjection('B',[user(0,100,opening),teacher(1,101,both('导数'))])
  assert.equal(a.plan.nodes[0].title,'连续')
  assert.equal(a.progressTime,101)
  const winner=a.source>b.source?'连续':'导数'
  for(const entries of [[a,b],[b,a]]){
    const {book}=fixture(t)
    const id=book(db=>db.publish(entries[0]))
    book(db=>db.publish(entries[1]))
    expect(book(db=>db.view(id)),winner,winner)
  }
})

test('Existing v1 snapshots without clocks recover only matching teacher sections, even before journal replay',t=>{
  const {book,dbFile}=fixture(t)
  const a=lessonProjection('A',[...idle,user(4,600,both('极限')),teacher(5,700,'~~~\n'+both('极限')+'\n~~~')])
  const b=lessonProjection('B',second)
  const id=book(db=>db.publish(a))
  book(db=>db.publish(b))
  const db=new DatabaseSync(dbFile)
  try {
    for(const row of db.prepare('SELECT id,body FROM source').all()){
      const snap=JSON.parse(row.body)
      delete snap.planTime
      delete snap.progressTime
      delete snap.projection
      db.prepare("UPDATE source SET body=?,hash='legacy' WHERE id=?").run(JSON.stringify(snap),row.id)
    }
  } finally {db.close()}
  expect(book(db=>db.view(id)),'导数','导数')
  expect(book(db=>db.view(id,b.source)),'导数','导数')
  const oldVersion=book(db=>db.version(id))
  book(db=>db.publish(a))
  assert.notEqual(book(db=>db.version(id)),oldVersion,'unchanged journal can be projected with clocks once')
  expect(book(db=>db.view(id)),'导数','导数')
})

test('Undated desktop history cannot displace dated evidence, but observed field changes and explicit rewrites count',t=>{
  const {book}=fixture(t)
  const plugin=lessonProjection('B',second)
  const id=book(db=>db.publish(plugin))
  const {source,plan:oldPlan,progress:oldProgress}=lessonProjection('A',first)
  const legacy={source,channel:'desktop',directory:plugin.directory,title:plugin.title,
    rows:[],attempts:[],mastery:[],plan:oldPlan,progress:oldProgress}
  const submit=(revision,changes={})=>book(db=>db.publish({...legacy,revision,updated:revision,...changes}))
  submit(300)
  expect(book(db=>db.view(id)),'导数','导数')
  expect(book(db=>db.view(id,plugin.source)),'导数','导数')
  const changed=lessonProjection('A',[...first,teacher(2,400,plan('积分'))]).plan
  submit(400,{plan:changed})
  expect(book(db=>db.view(id)),'积分','导数')
  book(db=>db.publish(lessonProjection('B',[...second,teacher(2,450,both('偏导'))])))
  submit(500,{plan:changed,rows:[{id:'comment',who:'user',time:500,text:'你好'}]})
  expect(book(db=>db.view(id)),'偏导','偏导')
  submit(600,{plan:changed,planTime:600})
  expect(book(db=>db.view(id)),'积分','偏导')
  assert.throws(()=>submit(700,{planTime:-3}))
  assert.throws(()=>submit(700,{progressTime:Number.MAX_SAFE_INTEGER+1}))
})

test('Paired notes do not date either field by notebook edits, nor the other field by a one-section edit',t=>{
  const {root,book}=fixture(t)
  const dir=path.join(root,'DSHLearn','数学')
  fs.mkdirSync(dir,{recursive:true})
  const notes=path.join(dir,'课堂笔记.md'),progressFile=path.join(dir,'学习进度.md')
  const update=(value,time)=>{
    fs.writeFileSync(progressFile,'<!-- learnharness:course:v1 -->\n'+value)
    fs.utimesSync(progressFile,time,time)
    const [snap]=scanNotes(root)
    return book(db=>db.publish(snap))
  }
  fs.writeFileSync(notes,'更新笔记')
  fs.utimesSync(notes,10,10)
  const id=update(both('笔记'),1)
  const journal=[user(0,1000,opening),teacher(1,2000,both('课堂'))]
  book(db=>db.publish(lessonProjection('B',journal)))
  expect(book(db=>db.view(id)),'课堂','课堂')
  update(plan('图形')+'\n'+progress('笔记'),3)
  expect(book(db=>db.view(id)),'图形','课堂')
  book(db=>db.publish(lessonProjection('B',[...journal,teacher(2,4000,plan('课堂新计划'))])))
  update(plan('图形')+'\n'+progress('新进度'),5)
  expect(book(db=>db.view(id)),'课堂新计划','新进度')
  update('# 学习进度\n\n## 目标与计划\n\n## 学习记录\n\n## 待复测\n',6)
  expect(book(db=>db.view(id)),'课堂新计划','课堂')
  update('# 学习进度\n\n## 目标与计划\n- [ ] 模板里的计划\n\n## 学习记录\n\n## 待复测\n',6.5)
  expect(book(db=>db.view(id)),'模板里的计划','课堂')
  update('上次停在第三节',7)
  assert.equal(book(db=>db.view(id).progress),'上次停在第三节')
})
