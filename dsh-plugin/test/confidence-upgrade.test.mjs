import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {lessonProjection} from '../sync/plugin.mjs'
import {createSessionProjections} from '../sync/session-projections.mjs'
import {withBook} from '../sync/store.mjs'

const start='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："计算"'
const user=(seq,content)=>({seq,time:1000+seq,type:'user/message',data:{source:{kind:'user'},content}})
const teacher=(seq,content)=>({seq,time:1000+seq,type:'assistant/message',data:{message:{content}}})
const quiz='### 随堂题 · 多选\n选出低于一半的把握度。\nA. 把握度：30%\nB. 把握度：70%\nC. 把握度：0%'
const answer='【作答 #2】\n选择：A. 把握度：30%；C. 把握度：0%\n把握度：90%'
const next='### 批改 · 正确\n\n### 随堂题 · 单选\n2+3？\nA. 4\nB. 5'
const choices=[user(1,start),teacher(2,quiz),user(3,answer),teacher(4,next)]
const prose=[user(1,start),teacher(2,'### 随堂题 · 简答\n写出一个低于一半的把握度。'),
  user(3,'【作答 #2】\n思路：举例\n把握度：30%'),teacher(4,next)]
const retry=[user(1,start),teacher(2,'### 随堂题 · 简答\n什么叫低于一半？'),
  user(3,'【作答 #2】\n把握度：70%\n思路：不超过一半'),teacher(4,'### 批改 · 需复习'),
  user(5,'【复测 #2】 请换一道题'),teacher(6,quiz.replace('随堂题','复测题')),
  user(7,answer.replace('#2','#6')),teacher(8,next)]
const missing=[...prose.slice(0,3),...retry.slice(3)]
const ungraded=[...choices.slice(0,3),teacher(4,next.slice(next.indexOf('### 随堂题')))]
const high=[user(1,start),teacher(2,quiz.replace('30%','120%')),
  user(3,answer.replace('30%','120%').replace('90%','0%')),teacher(4,next)]
const ascii=[user(1,start),teacher(2,'### 随堂题 · 简答\n怎么算？'),
  user(3,'【作答 #2】 把握度: 100%\r\n思路：先列式'),teacher(4,next)]

// Reproduce the full pre-fix v3 bytes, even when an optional confidence
// field precedes a recorded review or a mastery detail in the source.
function legacy(events){
  const snap=lessonProjection('compat',events)
  const answers=events.filter(e=>e.type==='user/message' && e.data.content.startsWith('【作答 #'))
  const readings=answers.map(e=>{
    const first=Number(/把握度：(\d+)%/u.exec(e.data.content)?.[1])
    return first>=0 && first<=100?first:undefined
  })
  snap.attempts=snap.attempts.map(({review,...item},i)=>({...item,confidence:readings[i],...(review&&{review})}))
  snap.mastery=snap.mastery.map((item,i)=>({...item,confidence:readings[i]}))
  return snap
}

function prepare(t,events,mutate){
  const dir=mkdtempSync(join(tmpdir(),'lh-confidence-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'workspace')
  mkdirSync(root)
  const book=fn=>withBook(root,fn,join(dir,'db'))
  const old=legacy(events)
  assert.equal(old.projection,3)
  mutate?.(old)
  const id=book(b=>b.publish(old))
  const view=()=>book(b=>b.view(id))
  const original=view()
  async function reopen(projections=createSessionProjections()){
    const snap=await projections.load(root,'compat',async()=>events)
    assert.equal(snap.revision,old.revision)
    assert.ok(snap.pendingDraft,'the next question should still be active')
    assert.equal(book(b=>projections.publishPlugin(b,snap)),id)
    return {sourceUnconfirmed:!projections.confirmedHash(snap),snap,view:view()}
  }
  return {book,view,reopen,old,original}
}
const evidence=s=>({attempts:s.attempts.map(q=>q.confidence??null),mastery:s.mastery.map(q=>q.confidence??null)})

for(const [name,events,before,after] of [
  ['option',choices,{attempts:[30],mastery:[30]},{attempts:[90],mastery:[90]}],
  ['learner prose',prose,{attempts:[30],mastery:[30]},{attempts:[null],mastery:[null]}],
  ['retest only',retry,{attempts:[70],mastery:[70,30]},{attempts:[70],mastery:[70,90]}],
  ['original and passed retry',missing,{attempts:[30],mastery:[30,30]},{attempts:[null],mastery:[null,90]}],
  ['ungraded original',ungraded,{attempts:[30],mastery:[]},{attempts:[90],mastery:[]}],
  ['invalid label with zero slider',high,{attempts:[null],mastery:[null]},{attempts:[0],mastery:[0]}],
  ['ASCII 100%',ascii,{attempts:[null],mastery:[null]},{attempts:[100],mastery:[100]}],
])test('v3 confirms corrected '+name+' confidence after a cold restart at the same revision',async t=>{
  const f=prepare(t,events)
  assert.deepEqual(evidence(f.original),before)
  const host=createSessionProjections()
  const rounds=[]
  for(const projection of [host,host,undefined]){
    const {snap,view,sourceUnconfirmed}=await f.reopen(projection)
    assert.deepEqual(evidence(snap),after)
    assert.deepEqual(view.rows,f.original.rows)
    assert.deepEqual(view.reviews,f.original.reviews)
    rounds.push({sourceUnconfirmed,...evidence(view)})
  }
  assert.deepEqual(rounds,Array(3).fill({sourceUnconfirmed:false,...after}))
  const corrected=f.view()
  f.book(b=>b.publishPlugin(f.old))
  assert.deepEqual(f.view(),corrected,'a legacy writer cannot undo a proven correction')
})

for(const [change,mutate] of [
  ['a different grade',snap=>{snap.attempts[0].grade='incorrect'}],
  ['an unrelated confidence',snap=>{snap.attempts[0].confidence=snap.mastery[0].confidence=50}],
  ['a different course label',snap=>{snap.title+='（其他）'}],
  ['a rewritten journal',snap=>{snap.rows[1].text+='（改）'}],
])test('same-offset correction never replaces '+change,async t=>{
  const f=prepare(t,choices,mutate)
  const {sourceUnconfirmed,view}=await f.reopen()
  assert.equal(sourceUnconfirmed,true)
  assert.deepEqual(view,f.original)
})
