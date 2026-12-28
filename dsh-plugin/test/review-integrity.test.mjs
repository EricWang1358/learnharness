import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { needsReview } from '../src/sync.js'
import { teacherContext } from '../sync/context.mjs'
import { lessonProjection } from '../sync/plugin.mjs'
import { withBook, workspaceKey } from '../sync/store.mjs'
import { indexReviewWrites, reviewVersions } from '../sync/review-versions.mjs'

const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："运算"'
const user=(seq,content)=>({type:'user/message',seq,time:100+seq,data:{source:{kind:'user'},content}})
const teacher=(seq,text)=>({type:'assistant/message',seq,time:100+seq,data:{message:{content:text}}})
const question=[user(0,start),teacher(1,'### 随堂题 · 简答\n2+3？'),user(2,'【作答 #1】\n思路：4'),teacher(3,'### 批改 · 需复习')]
const retry=[user(4,'【复测 #1】'),teacher(5,'### 复测题 · 简答\n3+3？'),user(6,'【作答 #5】\n思路：6'),teacher(7,'### 批改 · 正确')]

function fixture(t) {
  const parent=fs.realpathSync.native(os.tmpdir())
  const home=fs.mkdtempSync(path.join(parent,'lh-review-integrity-'))
  let db
  t.after(()=>{
    db?.close()
    assert.equal(path.dirname(fs.realpathSync.native(home)),parent)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(home,'workspace'),base=path.join(home,'library')
  fs.mkdirSync(root)
  const book=fn=>withBook(root,fn,base)
  const initial=lessonProjection('course',question)
  const id=book(b=>b.publish(initial))
  const key=initial.attempts[0].id
  db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))

  return {book,id,key,db,submit:()=>book(b=>b.publish(lessonProjection('course',[...question,...retry])))}
}

for(const time of [106,107,108])test('an embedded plugin pass uses the shared winner against a desktop attempt at '+time,t=>{
  const {book,id,key,submit,db}=fixture(t)
  const desktop={time,outcome:'incorrect',answer:'桌面原答'}
  book(b=>b.review(id,key,desktop))
  submit()
  const view=book(b=>b.view(id))
  const expected=time<107?{time:107,outcome:'independent',answer:'思路：6'}:desktop
  assert.deepEqual(view.reviews[key],expected)
  assert.deepEqual(view.attempts[0].review,expected)
  assert.equal(needsReview(view.attempts[0]),time>=107)
  assert.equal(teacherContext(view).includes('待复测'),time>=107)
  // Changing the visible winner must not erase the original plugin result.
  const body=db.prepare("SELECT body FROM source WHERE channel='plugin'").get().body
  assert.equal(JSON.parse(body).attempts[0].review.outcome,'independent')
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
})

test('a damaged shared clock hides only that verdict, never replaces the source, and permits retry after repair',t=>{
  const {book,id,key,submit,db}=fixture(t)
  submit()
  const read=()=>book(b=>b.view(id))
  const original=read()
  const getSource=()=>db.prepare('SELECT body FROM source WHERE course=?').get(id).body
  const body=getSource()
  const set=db.prepare('UPDATE review SET time=? WHERE course=? AND question=?')
  for(const damaged of [108,9223372036854775807n]){
    set.run(damaged,id,key)
    const view=read()
    assert.notEqual(view.version,original.version)
    assert.equal(view.updated,original.updated)
    assert.deepEqual(view.reviews,{})
    assert.equal(view.attempts[0].review,undefined)
    assert.equal(needsReview(view.attempts[0]),true)
    assert.throws(()=>book(b=>b.review(id,key,{time:110,outcome:'independent'})))
    assert.equal(getSource(),body)
    assert.equal(String(db.prepare('SELECT CAST(time AS TEXT) AS t FROM review').get().t),String(damaged))
  }
  set.run(107,id,key)
  assert.deepEqual(read(),original)
})

test('a legacy embedded review still works without a table row but a malformed copy is not graded',t=>{
  const {book,id,key,submit,db}=fixture(t)
  submit()
  db.exec('DELETE FROM review')
  const old=book(b=>b.view(id))
  assert.equal(old.attempts[0].id,key)
  assert.equal(old.attempts[0].review.outcome,'independent')
  const body=JSON.parse(db.prepare('SELECT body FROM source WHERE course=?').get(id).body)
  delete body.attempts[0].review.time
  db.prepare('UPDATE source SET body=? WHERE course=?').run(JSON.stringify(body),id)
  assert.equal(book(b=>b.view(id)).attempts[0].review,undefined)
  assert.equal(db.prepare('SELECT body FROM source WHERE course=?').get(id).body,JSON.stringify(body))
})

test('rollback on damaged v1 record leaves the source unchanged until the old writer repairs it',t=>{
  const {book,id,key,submit,db}=fixture(t)
  const before=db.prepare('SELECT body,hash FROM source').get()
  const bad=JSON.stringify({time:105,outcome:'incorrect',answer:{}})
  db.prepare('INSERT INTO review VALUES(?,?,?,?)').run(id,key,105,bad)
  assert.throws(submit)
  assert.deepEqual(db.prepare('SELECT body,hash FROM source').get(),before)
  assert.equal(db.prepare('SELECT value FROM review').get().value,bad)
  db.prepare('UPDATE review SET value=?').run(JSON.stringify({time:105,outcome:'incorrect'}))
  submit()
  assert.equal(book(b=>b.view(id)).reviews[key].outcome,'independent')
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
})


test('a corrupt newest row cannot hide the next valid clock or disturb other groups and courses',t=>{
  const {book,id,key,db}=fixture(t)
  const insert=db.prepare('INSERT INTO review VALUES(?,?,?,?)')
  db.exec('BEGIN')
  for(let i=0;i<140;i++){
    const time=300+i
    insert.run(id,i===139?key:i.toString(16).padStart(64,'0'),time,JSON.stringify({time,answer:'练习'+i,outcome:'assisted'}))
  }
  db.exec('COMMIT')
  const initial=lessonProjection('other',question)
  const other=book(b=>b.publish({...initial,directory:'DSHLearn/其他',title:'其他'}))
  book(b=>b.review(other,initial.attempts[0].id,{time:439,outcome:'independent'}))
  const versions=()=>book(b=>b.list().map(({id,updated,version})=>({id,updated,version})))
  const first=versions()
  const original=first.find(v=>v.id===id)
  assert.equal(original.updated,439)
  const change=db.prepare('UPDATE review SET value=? WHERE course=? AND question=?')
  change.run(JSON.stringify({time:439,outcome:'independent',answer:[]}),id,key)
  const changed=versions()
  assert.equal(changed[0].id,other)
  assert.equal(changed[1].updated,438)
  assert.notEqual(changed[1].version,original.version)
  assert.deepEqual(changed[0],first.find(v=>v.id===other))
  assert.equal(Object.keys(book(b=>b.reviews(id))).length,139)
  change.run(JSON.stringify({time:439,answer:'练习139',outcome:'assisted'}),id,key)
  assert.deepEqual(versions(),first)
})

test('a same-time legacy edit changes only its own course version even for long answers and equal sizes',t=>{
  const {book,id,key,db}=fixture(t)
  const initial=lessonProjection('neighbor',question)
  const other=book(b=>b.publish({...initial,directory:'DSHLearn/邻课',title:'邻课'}))
  const insert=db.prepare('INSERT INTO review VALUES(?,?,?,?)')
  const text='练'.repeat(2700)
  const encode=tail=>JSON.stringify({time:120,outcome:'assisted',answer:text+tail})
  db.exec('BEGIN')
  for(let i=0;i<130;i++){
    const course=i%2?other:id
    insert.run(course,i===0?key:i.toString(16).padStart(64,'0'),120,encode('甲'))
  }
  db.exec('COMMIT')
  const read=()=>book(b=>{
    const list=b.list()
    const view=b.view(id)
    assert.equal(view.version,list.find(item=>item.id===id).version)
    assert.equal(b.version(id),view.version)
    return {version:view.version,answer:view.reviews[key].answer,neighbor:list.find(item=>item.id===other).version}
  })
  const before=read()
  const change=db.prepare('UPDATE review SET value=? WHERE course=? AND question=?')
  change.run(encode('乙'),id,key)
  const after=read()
  assert.notEqual(before.version,after.version)
  assert.equal(after.answer,text+'乙')
  assert.equal(before.neighbor,after.neighbor)
  change.run(encode('甲'),id,key)
  assert.deepEqual(read(),before)
})

test('a malformed binary cell cannot set the review clock or conceal repair to identical text',t=>{
  const {book,id,key,db}=fixture(t)
  const visible=()=>book(b=>b.view(id))
  const first=visible()
  const review={time:800,outcome:'assisted',answer:'旧库修复'}
  db.prepare('INSERT INTO review VALUES(?,?,?,?)').run(id,key,review.time,Buffer.from(JSON.stringify(review)))
  const bad=visible()
  assert.equal(bad.updated,first.updated)
  assert.equal(bad.reviews[key],undefined)
  db.prepare('UPDATE review SET value=CAST(value AS TEXT) WHERE course=? AND question=?').run(id,key)
  const fixed=visible()
  assert.notEqual(fixed.version,bad.version)
  assert.equal(fixed.updated,review.time)
  assert.deepEqual(fixed.reviews[key],review)
})

function unindexed(db){
  db.exec('DROP TRIGGER review_stamp_insert; DROP TRIGGER review_stamp_update; DROP TRIGGER review_stamp_delete; DROP TABLE review_stamp')
}

test('v1 reads keep their original schema, then a real write installs revision tracking atomically',t=>{
  const {book,id,key,db}=fixture(t)
  unindexed(db)
  const schema=()=>db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()
  const prior=schema()
  const item={time:600,outcome:'assisted',answer:'旧稿'}
  db.prepare('INSERT INTO review VALUES(?,?,?,?)').run(id,key,item.time,JSON.stringify(item))
  const version=book(b=>b.version(id))
  assert.equal(book(b=>b.view(id)).version,version)
  assert.deepEqual(book(b=>b.review(id,key,item)),item)
  assert.deepEqual(schema(),prior)
  // Failure after provisioning cannot leave a partial schema or stale key.
  db.exec("CREATE TRIGGER artificial_failure AFTER INSERT ON review BEGIN SELECT raise(ABORT,'fixture'); END")
  const blocked=schema()
  const update={time:700,outcome:'incorrect',answer:'第一次改判'}
  assert.throws(()=>book(b=>b.review(id,key,update)),/fixture/u)
  assert.deepEqual(schema(),blocked)
  db.exec('DROP TRIGGER artificial_failure')
  assert.equal(book(b=>b.version(id)),version)
  assert.deepEqual(book(b=>b.review(id,key,update)),update)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'review_stamp*'").get().n,4)
  const current=book(b=>b.version(id))
  assert.notEqual(current,version)
  db.prepare('UPDATE review SET time=?,value=?').run(item.time,JSON.stringify(item))
  assert.equal(book(b=>b.version(id)),version)
})

test('a partial auxiliary index cannot certify unchanged legacy answers',t=>{
  const {book,id,key,db}=fixture(t)
  const update=text=>JSON.stringify({time:900,outcome:'assisted',answer:text})
  db.prepare('INSERT INTO review VALUES(?,?,?,?)').run(id,key,900,update('甲'))
  const before=book(b=>b.version(id))
  db.exec('DROP TRIGGER review_stamp_update')
  db.prepare('UPDATE review SET value=?').run(update('乙'))
  const after=book(b=>b.version(id))
  assert.notEqual(after,before)
  assert.equal(book(b=>b.view(id)).reviews[key].answer,'乙')
  db.prepare('UPDATE review SET value=?').run(update('甲'))
  assert.equal(book(b=>b.version(id)),before)
})

test('cached versions follow external replacements, moves, rollbacks and deletes across open books',t=>{
  const {book,id,key,db}=fixture(t)
  const initial=lessonProjection('neighbor',question)
  const other=book(b=>b.publish({...initial,directory:'DSHLearn/邻课',title:'邻课'}))
  const update=answer=>JSON.stringify({time:501,outcome:'assisted',answer})
  const insert=db.prepare('INSERT OR REPLACE INTO review VALUES(?,?,?,?)')
  const revision=course=>db.prepare('SELECT revision FROM review_stamp WHERE course=?').get(course)?.revision
  book(b=>{
    const empty=b.list()
    insert.run(id,key,501,update('甲'))
    const first=b.list(), epoch=revision(id)
    assert.match(epoch,/^[A-F0-9]{32}$/u)
    db.exec('BEGIN IMMEDIATE')
    insert.run(id,key,501,update('乙'))
    assert.notEqual(revision(id),epoch)
    assert.deepEqual(b.list(),first)
    db.exec('ROLLBACK')
    assert.equal(revision(id),epoch)
    assert.deepEqual(b.list(),first)
    insert.run(id,key,501,update('乙'))
    assert.notDeepEqual(b.list(),first)
    db.prepare('UPDATE review SET course=? WHERE course=?').run(other,id)
    assert.deepEqual(b.view(id).reviews,{})
    assert.equal(b.view(other).reviews[key].answer,'乙')
    assert.equal(b.version(id),empty.find(x=>x.id===id).version)
    assert.notEqual(b.version(other),empty.find(x=>x.id===other).version)
    db.exec('DELETE FROM review')
    assert.deepEqual(b.list(),empty)
  })
})

test('a full review cache keeps this page’s hits when the next course arrives',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('PRAGMA trusted_schema=OFF; CREATE TABLE review(course TEXT, question TEXT, time INTEGER, value TEXT, PRIMARY KEY(course,question)); BEGIN')
  indexReviewWrites(db)
  const put=db.prepare('INSERT INTO review VALUES(?,?,?,?)')
  const add=n=>put.run(String(n).padStart(64,'0'),'entry',1,'{"time":1,"outcome":"assisted"}')
  for(let n=0;n<1024;n++)add(n)
  db.exec('COMMIT')
  let scans=0
  const prepare=db.prepare.bind(db)
  db.prepare=sql=>{
    if(sql.includes('CAST(value AS BLOB)'))scans++
    return prepare(sql)
  }
  const page=()=>{
    scans=0
    const rows=Array.from(reviewVersions(db))
    return {rows,scans}
  }
  assert.equal(page().scans,1024)
  assert.equal(page().scans,0)
  add(1024)
  const extended=page()
  assert.equal(extended.scans,1)
  assert.deepEqual(page(),extended)
  assert.deepEqual(page(),extended)
})

// The legacy course-only revision schema must remain readable on upgrade.
// Reproduce the exact previous SQL here, independent of the new definitions.
function courseOnly(db){
  db.exec('CREATE TABLE review_stamp(course TEXT PRIMARY KEY,revision TEXT NOT NULL)')
  const put=who=>'INSERT INTO review_stamp(course,revision) VALUES('+who+'.course,hex(randomblob(16))) '+
    'ON CONFLICT(course) DO UPDATE SET revision=excluded.revision;'
  for(const op of ['INSERT','DELETE','UPDATE']){
    db.exec('CREATE TRIGGER review_stamp_'+op.toLowerCase()+' AFTER '+op+' ON review BEGIN '+
      (op==='INSERT'?'':put('OLD'))+(op==='DELETE'?'':put('NEW'))+' END')
  }
}

test('a known course-only index upgrades with the first actual write and rolls back on refusal',t=>{
  const {book,id,key,db}=fixture(t)
  unindexed(db)
  courseOnly(db)
  const original={time:401,outcome:'assisted',answer:'旧答'}
  db.prepare('INSERT INTO review VALUES(?,?,?,?)').run(id,key,401,JSON.stringify(original))
  const schema=()=>db.prepare("SELECT name,sql FROM sqlite_schema WHERE name GLOB 'review_stamp*' ORDER BY name").all()
  const before=schema()
  const stamp=()=>db.prepare('SELECT revision FROM review_stamp WHERE course=?').get(id).revision
  const revision=stamp()
  const version=book(b=>b.version(id))
  assert.deepEqual(book(b=>b.review(id,key,original)),original)
  assert.deepEqual(schema(),before)
  assert.throws(()=>indexReviewWrites(db),/transaction/u)
  db.exec("CREATE TRIGGER reject_retry AFTER INSERT ON review BEGIN SELECT raise(ABORT,'fixture'); END")
  const newer={time:402,outcome:'incorrect',answer:'待复习'}
  assert.throws(()=>book(b=>b.review(id,key,newer)),/fixture/u)
  assert.deepEqual(schema(),before)
  assert.equal(stamp(),revision)
  db.exec('DROP TRIGGER reject_retry')
  assert.deepEqual(book(b=>b.review(id,key,newer)),newer)
  assert.equal(db.prepare('SELECT prior FROM review_stamp').get().prior,revision)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
  assert.notEqual(book(b=>b.version(id)),version)
  db.prepare('UPDATE review SET time=?,value=?').run(401,JSON.stringify(original))
  assert.equal(book(b=>b.version(id)),version)
})

test('one legacy edit revisits only its range, and all layouts reproduce the direct version',t=>{
  const books=Array.from({length:3},()=>{
    const db=new DatabaseSync(':memory:')
    t.after(()=>db.close())
    db.exec('PRAGMA trusted_schema=OFF; CREATE TABLE review(course TEXT,question TEXT,time INTEGER,value TEXT,PRIMARY KEY(course,question))')
    return db
  })
  const [,legacy,tracked]=books
  courseOnly(legacy)
  tracked.exec('BEGIN')
  indexReviewWrites(tracked)
  tracked.exec('COMMIT')
  const key=i=>(i%16).toString(16)+i.toString(16).padStart(63,'0')
  const encode=(text,time=90)=>JSON.stringify({time,outcome:'incorrect',answer:'题'.repeat(512)+text})
  for(const db of books){
    const put=db.prepare("INSERT INTO review VALUES('main',?,?,?)")
    for(let i=0;i<128;i++)put.run(key(i),90,encode('甲'))
  }
  let reads=0
  const prepare=tracked.prepare.bind(tracked)
  tracked.prepare=sql=>{
    const statement=prepare(sql)
    if(sql.includes('CAST(value AS BLOB)')){
      const iterate=statement.iterate.bind(statement)
      statement.iterate=function*(...args){for(const row of iterate(...args)){reads++;yield row}}
    }
    return statement
  }
  const run=(sql,...args)=>{for(const db of books)db.prepare(sql).run(...args)}
  const read=expected=>{
    reads=0
    const [direct,coarse,local]=books.map(db=>Array.from(reviewVersions(db)))
    assert.deepEqual(local,direct)
    assert.deepEqual(coarse,direct)
    assert.equal(reads,expected)
    return direct[0]
  }
  const first=read(128)
  read(0)
  const edit='UPDATE review SET value=? WHERE question=?'
  run(edit,encode('乙'),key(0))
  assert.notEqual(read(8).hash,first.hash)
  run(edit,encode('甲'),key(0))
  assert.deepEqual(read(8),first)
  run(edit,encode('丙'),key(2))
  run(edit,encode('丁'),key(7))
  read(128)
  run('UPDATE review SET question=? WHERE question=?',key(136),key(7))
  read(128)
  run('UPDATE review SET time=500,value=? WHERE question=?',encode('高',500),key(15))
  assert.equal(read(8).updated,500)
  run('DELETE FROM review WHERE question=?',key(15))
  assert.equal(read(7).updated,90)
  assert.equal(tracked.prepare('SELECT count(*) AS n FROM review_stamp').get().n,1)
})

test('unknown auxiliary schemas cannot be mistaken for an absent or upgradeable index',t=>{
  const {book,id,key,db}=fixture(t)
  unindexed(db)
  db.exec("CREATE TABLE Review_Stamp(note TEXT); INSERT INTO Review_Stamp VALUES('untouched')")
  const before=db.prepare('PRAGMA schema_version').get().schema_version
  const value={time:150,outcome:'assisted',answer:'原文'}
  assert.deepEqual(book(b=>b.review(id,key,value)),value)
  const first=book(b=>b.version(id))
  db.prepare('UPDATE review SET value=?').run(JSON.stringify({...value,answer:'修正'}))
  assert.notEqual(book(b=>b.version(id)),first)
  assert.equal(db.prepare('PRAGMA schema_version').get().schema_version,before)
  assert.equal(db.prepare('SELECT note FROM Review_Stamp').get().note,'untouched')
})
