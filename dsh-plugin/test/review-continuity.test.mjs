import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {project} from '../src/lesson.js'
import {reviewTarget} from '../src/retest.js'
import {lessonProjection} from '../sync/plugin.mjs'
import {fixture} from './studio-fixture.mjs'

const miss='### 批改 · 需复习\n请再想一想。'
const pass='### 批改 · 正确\n计算无误。'
const first='### 随堂题 · 简答\n漏批的第一题'
const other='### 随堂题 · 简答\n已批的第二题'
const quiz='### 随堂题 · 单选\n下列哪个数是偶数？\nA. 三\nB. 四'
const response=id=>'【作答 #'+id+'】\n思路：三'
const supplement='【补充批改 #2】'
const learner=(seq,content)=>({event:{seq,time:100,type:'user/message',data:{source:{kind:'user'},content}}})
const teacher=(seq,content)=>({event:{seq,time:100,type:'assistant/message',data:{message:{content}}}})
const user=(id,text)=>({id,text,time:100,who:'user'})
const tutor=(id,text,extra)=>({id,text,time:100,who:'teacher',...extra})
const byName=(app,title)=>[...app.shadow.querySelectorAll('button')].find(b=>b.textContent===title)
const click=button=>act(async()=>{assert.ok(button&&!button.disabled);button.click()})
const openReview=app=>click(app.shadow.querySelector('button[aria-label="错题复测"]'))
const add=(app,id,...rows)=>act(async()=>{
  const journal=app.bindings.get(id).eventSource
  journal.publish({entries:[...journal.getSnapshot().entries,...rows]})
})

// Even a repeated legacy exercise ID and identical question wording
// must not make the two courses' unsubmitted answers interchangeable.
async function classroom(t){
  const writes=[]
  t.after(()=>assert.deepEqual(writes,[]))
  return fixture(t,{connection:{isLoopback:true,rpc:{async call(api,method,payload){
    if(payload.action==='list')return {ok:true,value:[]}
    if(payload.action!=='view')writes.push(payload.action)
    return {ok:true,value:{originals:{2:'a'.repeat(64),4:'c'.repeat(64)},reviews:{},
      rows:[],attempts:[],mastery:[],passed:[]}}
  }}}})
}

for(const verdict of [miss,pass]){
  test('a late supplement targets the earlier exercise after the second was '+(verdict===miss?'missed':'passed'),async t=>{
    const app=await classroom(t)
    await add(app,'甲',teacher(2,first),learner(3,response(2)),teacher(4,other),learner(5,response(4)),teacher(6,verdict))
    const gate=app.pause('甲','prompt')
    await click(byName(app,'补充批改'))
    const prompt=app.prompts[0].content[0].text
    assert.ok(prompt.startsWith(supplement))
    await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
    const {session}=app.bindings.get('甲')
    await act(async()=>session.publish({running:true}))
    await add(app,'甲',learner(7,prompt),teacher(8,miss))
    await act(async()=>session.publish({running:false}))
    await click(byName(app,'去复测'))
    assert.match(app.shadow.querySelector('[data-testid=retest-original]').textContent,/漏批的第一题/u)
    assert.equal(app.prompts.length,1)
  })
}

test('only verified verdicts redirect the latest review through follow-ups, supplements and variations',()=>{
  const rows=[tutor(2,first),user(3,response(2)),tutor(4,other),user(5,response(4))]
  const checkpoint={}
  const target=(expected,...more)=>{
    rows.push(...more)
    const state=project(rows,undefined,undefined,checkpoint)
    assert.equal(reviewTarget(state,[]),expected)
    assert.deepEqual(state,project(rows))
  }
  target(null) // No verdict for either question.
  target('local/4',tutor(6,miss))
  target('local/4',user(7,supplement),tutor(8,miss,{replyTo:3}))
  target('local/4',user(9,supplement),tutor(10,miss,{interrupted:true}))
  target('local/4',user(11,supplement),tutor(12,'### 课堂笔记\n'+miss))
  target('local/2',user(13,supplement),tutor(14,miss,{replyTo:13}))
  target('local/2',user(15,'再讲一遍'),tutor(16,'注意进位。'))
  target(null,user(17,'【复测 #2】'),tutor(18,'### 复测题 · 简答\n三加四？'),user(19,response(18)))
  target('local/2',tutor(20,miss))
  target(null,user(21,'【复测 #2】'),tutor(22,'### 复测题 · 简答\n四加五？'),user(23,response(22)),tutor(24,pass))
})

test('a correct supplement does not send the learner to a different previous miss',()=>{
  const state=project([tutor(2,first),user(3,response(2)),tutor(4,other),user(5,response(4)),tutor(6,miss),
    user(7,supplement),tutor(8,pass)])
  assert.equal(reviewTarget(state,[]),null)
  assert.deepEqual(state.missed.map(q=>q.id),[4])
})

test('the resumed original takes ownership back from the failed variation without changing the sync snapshot',()=>{
  const rows=[tutor(2,first),user(3,response(2)),tutor(4,miss),tutor(5,other),
    user(6,'【复测 #2】 先保留未答题 #5，请另出题。'),tutor(7,'### 复测题 · 简答\n三加四？'),
    user(8,response(7)),tutor(9,miss)]
  assert.equal(project(rows).pending.id,5)
  assert.equal(reviewTarget(project([...rows,user(10,'【跳过 #5】')]),[]),null)
  assert.equal(reviewTarget(project([...rows,user(10,'【我还不会 #5】')]),[]),'local/5')
  const completed=[...rows,user(10,response(5)),tutor(11,miss)]
  assert.equal(reviewTarget(project(completed),[]),'local/5')
  const start='/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题：""'
  const snap=lessonProjection('甲',[learner(1,start),...completed.map(r=>
    (r.who==='teacher'?teacher:learner)(r.id,r.text))].map(row=>row.event))
  assert.deepEqual(snap.attempts.map(q=>q.question),['漏批的第一题','已批的第二题'])
  assert.doesNotMatch(JSON.stringify(snap),/lastOutcomeId/u)
})

test('switching courses inside one window keeps each original retry separate and unsubmitted',async t=>{
  const app=await classroom(t)
  for(const id of ['甲','乙'])await add(app,id,teacher(2,quiz),learner(3,response(2)),teacher(4,miss))
  const find=name=>app.shadow.querySelector('[data-testid=retest-'+name+']')
  const option=i=>app.shadow.querySelector('[data-retest-option="'+i+'"]')
  const write=async(i,text)=>{
    await openReview(app)
    assert.ok(find('check').disabled)
    await act(async()=>{
      const input=find('answer')
      input.value=text
      input.dispatchEvent(new window.Event('input',{bubbles:true}))
    })
    await act(async()=>{option(i).checked=true;option(i).click()})
  }
  await write(1,'甲的复测思路')
  await app.click('乙')
  await write(0,'乙的复测思路')
  for(const [id,i] of [['甲',1],['乙',0]]){
    await app.click(id)
    assert.equal(app.title(),id)
    await openReview(app)
    assert.equal(option(i).checked,true)
    assert.equal(option(1-i).checked,false)
    await click(find('check'))
    assert.ok(app.shadow.querySelector('.practice-comparison').textContent.includes(id+'的复测思路'))
  }
  assert.equal(app.prompts.length,0)
})
