import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {actionText} from '../src/lesson.js'
import {needsReview,sharedQuestion} from '../src/sync.js'
import {activeSharedReview,lessonProjection} from '../sync/plugin.mjs'
import {withBook,workspaceKey} from '../sync/store.mjs'

const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："计算"'
const user=(seq,text)=>({seq,time:1000+seq,type:'user/message',data:{source:{kind:'user'},content:text}})
const teacher=(seq,text)=>({seq,time:1000+seq,type:'assistant/message',data:{message:{content:text}}})
const base=[user(1,start),teacher(2,'### 随堂题 · 简答\n2+3？'),
  user(3,'【作答 #2】\n思路：4'),teacher(4,'### 批改 · 需复习')]
const root=lessonProjection('root',base)
const key=root.attempts[0].id
const falsePass={time:1009,answer:'思路：5',outcome:'independent'}
const note=passed=>'### 课堂笔记\n以下是示例\n### 批改 · '+(passed?'正确':'需复习')
const retry=(shared=false,passed=true)=>[
  ...(shared?[user(1,start),user(5,sharedQuestion(key))]:[...base,user(5,actionText('复测',{id:2,stem:'2+3？'}))]),
  teacher(6,'### 复测题 · 简答\n1+4？'),user(7,'【作答 #6】\n思路：5'),
  user(8,'【整理课堂笔记】'),teacher(9,note(passed)),
]

function fixture(t){
  const temp=fs.realpathSync.native(os.tmpdir())
  const dir=fs.mkdtempSync(path.join(temp,'lh-teaching-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(dir)),temp)
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const workspace=path.join(dir,'work'),library=path.join(dir,'db')
  fs.mkdirSync(workspace)
  const book=fn=>withBook(workspace,fn,library)
  return {book,file:path.join(library,workspaceKey(workspace)+'.sqlite')}
}

test('v1 and v2 reproject once on the identical journal. Notebook examples lose grades, never answers',t=>{
  for(const projection of [undefined,2])for(const passed of [true,false]){
    const {book}=fixture(t)
    const events=[user(1,start),teacher(2,'### 随堂题 · 单选\n哪一项不属于多选题？\nA. 甲\nB. 乙'),
      user(3,'【作答 #2】\n选择：A. 甲；B. 乙\n把握度：70%'),user(4,'【整理课堂笔记】'),teacher(5,note(passed))]
    const current=lessonProjection('choices',events)
    assert.equal(current.projection,3)
    const question=current.attempts[0]
    const old={...current,projection,attempts:[{...question,multiple:true,grade:passed?'correct':'incorrect',
      time:1005,feedback:'### 批改 · '+(passed?'正确':'需复习')}],
      mastery:[{name:'计算',time:1005,correct:passed,detail:question.question}]}
    const id=book(b=>b.publish(old))
    const first=book(b=>b.view(id))
    book(b=>b.publish({...current,rows:current.rows.map(r=>({...r,text:'另一份日志'}))}))
    assert.equal(book(b=>b.version(id)),first.version)
    // The rendered opening hides the original path. A changed binding
    // cannot use the visible transcript alone to redirect the course.
    book(b=>b.publish({...current,directory:'DSHLearn/其他',title:'其他'}))
    assert.equal(book(b=>b.byPath('DSHLearn/其他')),undefined)
    book(b=>b.publish(current))
    const fixed=book(b=>b.view(id))
    assert.notEqual(fixed.version,first.version)
    assert.deepEqual(fixed.rows,first.rows)
    assert.deepEqual(fixed.mastery,[])
    assert.equal(fixed.attempts[0].grade,'ungraded')
    assert.equal(fixed.attempts[0].time,1003)
    assert.equal(fixed.attempts[0].feedback,undefined)
    assert.equal(fixed.attempts[0].multiple,false)
    assert.equal(fixed.attempts[0].answer,'选择：A. 甲；B. 乙\n把握度：70%')
    assert.equal(fixed.attempts[0].confidence,70)
    book(b=>{b.publish(old);b.publish({...current,attempts:old.attempts})})
    assert.deepEqual(book(b=>b.view(id)),fixed)
  }
})

test('a false local pass is excluded without deleting the original verdict. A genuine later pass survives replay',t=>{
  const {book,file}=fixture(t)
  const current=lessonProjection('root',retry())
  const old={...current,projection:2,attempts:[{...root.attempts[0],review:falsePass}]}
  const id=book(b=>b.publish(old))
  assert.deepEqual(book(b=>b.reviews(id))[key],falsePass)
  book(b=>b.publish(current))
  const fixed=book(b=>b.view(id))
  assert.ok(needsReview(fixed.attempts[0]))
  assert.deepEqual(fixed.mastery.map(m=>m.correct),[false])
  assert.deepEqual(fixed.reviews,{})
  assert.deepEqual(book(b=>b.corrections(id)),[])
  const db=new DatabaseSync(file,{readOnly:true})
  try{
    assert.deepEqual(JSON.parse(db.prepare('SELECT value FROM review WHERE question=?').get(key).value),falsePass)
    const rows=db.prepare('SELECT action,evidence FROM review_repair').all()
    assert.equal(rows.length,1)
    assert.equal(rows[0].action,'ignored')
    const evidence=JSON.parse(rows[0].evidence)
    assert.equal(evidence.prior,undefined,'older clients cannot offer a decision on an automatic exclusion')
    assert.deepEqual(evidence.ignored,falsePass)
    assert.equal(evidence.source,current.source)
    assert.equal(evidence.verdict,current.rows.at(-1).id)
  }finally{db.close()}
  const real={...falsePass,time:1060}
  book(b=>{
    b.review(id,key,real,null)
    b.publish(old)
    b.publish(current)
    assert.deepEqual(b.view(id).attempts[0].review,real)
  })
})

test('only the original source hash can identify a historic shared review. External results stay intact',t=>{
  for(const passed of [true,false])for(const verified of [true,false]){
    const {book}=fixture(t)
    const current=lessonProjection('remote',retry(true,passed))
    const review={...falsePass,outcome:passed?'independent':'incorrect'}
    const old={...current,projection:2,reviews:verified?[{id:key,review}]:[]}
    const id=book(b=>b.publish(root))
    if(!verified)book(b=>b.review(id,key,review,null))
    book(b=>b.publish(old))
    assert.deepEqual(book(b=>b.reviews(id))[key],review)
    book(b=>b.publish(current))
    const fixed=book(b=>b.view(id))
    assert.deepEqual(fixed.reviews[key],verified?undefined:review)
    assert.deepEqual(fixed.attempts[0].review,verified?undefined:review)
    assert.deepEqual(fixed.mastery.map(m=>m.correct),[false])
    assert.equal(fixed.ignoredReviews,undefined)
    assert.equal(fixed.legacyReviews,undefined)
  }
})

test('a later explicit grade supersedes a false pass in the very first replay without changing another card',t=>{
  const {book}=fixture(t)
  const initial=lessonProjection('root',retry())
  const old={...initial,projection:undefined,attempts:[{...root.attempts[0],review:falsePass}]}
  const id=book(b=>b.publish(old))
  const events=[...retry(),user(10,'继续'),teacher(11,'### 随堂题 · 简答\n3+3？'),
    user(12,'【作答 #11】\n思路：6'),teacher(13,'### 批改 · 正确'),
    user(14,'【补充批改 #6】'),teacher(15,'### 批改 · 正确')]
  book(b=>b.publish(lessonProjection('root',events)))
  const fixed=book(b=>b.view(id))
  assert.deepEqual(fixed.attempts.map(q=>[q.grade,q.time]),[['incorrect',1004],['correct',1013]])
  assert.deepEqual(fixed.reviews[key],{...falsePass,time:1015})
  assert.deepEqual(fixed.mastery.map(m=>m.time),[1004,1013,1015])
  assert.deepEqual(book(b=>b.corrections(id)),[])
})

test('a native learner reply remains visible when its old notebook verdict is withdrawn',t=>{
  const {book}=fixture(t)
  const events=[...retry().slice(0,6),user(7,'思路：5'),teacher(9,note(true))]
  const current=lessonProjection('root',events)
  const old={...current,projection:2,attempts:[{...root.attempts[0],review:falsePass}]}
  const id=book(b=>b.publish(old))
  const before=book(b=>b.view(id))
  book(b=>b.publish(current))
  const after=book(b=>b.view(id))
  assert.equal(after.reviews[key],undefined)
  assert.ok(needsReview(after.attempts[0]))
  assert.deepEqual(after.rows,before.rows)
  assert.equal(after.rows.at(-2).text,'思路：5')
  assert.equal(after.rows.at(-1).text,note(true))
})

test('the upgrade cannot override a prior human decision to keep the original outcome',t=>{
  const {book}=fixture(t)
  const current=lessonProjection('root',retry())
  const old={...current,projection:undefined,attempts:[{...root.attempts[0],review:falsePass}]}
  const id=book(b=>b.publish(old))
  const alternate={id:'b'.repeat(64),question:'1+4？',grade:'correct',time:1009,answer:falsePass.answer}
  book(b=>{
    b.publish({...current,projection:2,attempts:[root.attempts[0],alternate]})
    const [entry]=b.corrections(id)
    b.decide(id,b.version(id),entry.serial,'keep')
    b.publish({...old,projection:2,revision:11})
    b.publish({...current,revision:11})
  })
  assert.equal(book(b=>b.corrections(id))[0].action,'keep')
  assert.deepEqual(book(b=>b.view(id)).reviews[key],falsePass)
})

test('a second shared review appended before the first upgrade does not obscure the earlier journal proof',t=>{
  const {book}=fixture(t)
  const initial=lessonProjection('remote',retry(true))
  const id=book(b=>b.publish(root))
  book(b=>b.publish({...initial,projection:2,reviews:[{id:key,review:falsePass}]}))
  const current=lessonProjection('remote',[...retry(true),
    user(10,'【补充批改 #6】'),teacher(11,'### 批改 · 需复习'),
    user(12,sharedQuestion(key)),teacher(13,'### 复测题 · 简答\n3+4？'),
    user(14,'【作答 #13】\n思路：7'),teacher(15,'### 批改 · 正确')])
  book(b=>b.publish(current))
  assert.deepEqual(book(b=>b.view(id)).reviews[key],{time:1015,answer:'思路：7',outcome:'independent'})
})

test('an earlier ungraded shared review does not restrict a later ordinary lesson unless explicitly targeted',()=>{
  const events=retry(true)
  assert.equal(activeSharedReview(events),true)
  events.push(user(10,'继续'),teacher(11,'### 随堂题 · 简答\n3+3？'))
  assert.equal(activeSharedReview(events),false)
  assert.equal(activeSharedReview(events,6),true)
})
