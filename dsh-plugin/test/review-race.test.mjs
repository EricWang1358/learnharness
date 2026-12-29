import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {sharedQuestion} from '../src/sync.js'
import {fixture} from './studio-fixture.mjs'

const teacher=(seq,content)=>({event:{seq,time:100,type:'assistant/message',data:{message:{content}}}})
const learner=(seq,content)=>({event:{seq,time:100,type:'user/message',data:{source:{kind:'user'},content}}})
const answer=id=>'【作答 #'+id+'】\n思路：三'
const quiz='### 随堂题 · 简答\n本地原题'
const miss='### 批改 · 需复习\n请再想一想。'
const pass='### 批改 · 正确\n计算无误。'
const main={id:'a'.repeat(64),grade:'incorrect',time:10,channel:'desktop',question:'同步原题',answer:'一'}
const byName=(app,name)=>[...app.shadow.querySelectorAll('button')].find(b=>b.textContent===name)
const click=button=>act(async()=>{assert.ok(button&&!button.disabled);button.click()})
const add=(app,id,...rows)=>act(async()=>{
  const journal=app.bindings.get(id).eventSource
  journal.publish({entries:[...journal.getSnapshot().entries,...rows]})
})

async function coldReview(t){
  const gate=Promise.withResolvers(),writes=[]
  const app=await fixture(t,{connection:{isLoopback:true,rpc:{async call(api,method,payload){
    if(payload.action==='list')return {ok:true,value:[]}
    if(payload.action!=='view')writes.push(payload.action)
    return gate.promise
  }}}})
  t.after(()=>{assert.deepEqual(writes,[]);assert.equal(app.prompts.length,0)})
  await add(app,'甲',teacher(2,quiz),learner(3,answer(2)),teacher(4,miss),
    learner(5,sharedQuestion(main.id)),teacher(6,'### 复测题 · 简答\n本地变式'),learner(7,answer(6)),teacher(8,miss))
  await click(byName(app,'去复测'))
  const find=selector=>app.shadow.querySelector(selector)
  assert.match(find('.practice-detail').textContent,/本地变式/u)
  const load=(attempts,extra)=>act(async()=>gate.resolve({ok:true,value:{
    rows:[],mastery:[],attempts,originals:{2:'b'.repeat(64)},reviews:{},passed:[],...extra,
  }}))
  return {app,find,load}
}

test('a cold review shortcut follows the verified shared original onto its page',async t=>{
  const {app,find,load}=await coldReview(t)
  const newer=Array.from({length:18},(_,i)=>({...main,id:String(i).padStart(64,'0'),time:200+i,question:'其他题 '+i}))
  await load([main,...newer])
  assert.equal(find('[data-retest-status=pending]').textContent.trim(),'待复测 20')
  assert.match(find('.practice').textContent,/2 \/ 2/u)
  assert.match(find('.practice-list [aria-pressed=true]').textContent,/同步原题/u)
  assert.match(find('[data-testid=retest-original]').textContent,/同步原题/u)
  await click(byName(app,'上一页'))
  assert.match(find('.practice-list [aria-pressed=true]').textContent,/其他题 17/u)
})

test('a late shared original cannot replace a different exercise selected by the learner',async t=>{
  const {app,find,load}=await coldReview(t)
  const local=[...app.shadow.querySelectorAll('.practice-list button')].find(b=>b.textContent.includes('本地原题'))
  await click(local)
  await load([main])
  assert.match(find('.practice-list [aria-pressed=true]').textContent,/本地原题/u)
  assert.match(find('[data-testid=retest-original]').textContent,/本地原题/u)
})

for(const mode of ['legacy','duplicate','unconfirmed']){
  test(mode+' sync data cannot redirect a local retry to an unverified original',async t=>{
    const {app,find,load}=await coldReview(t)
    if(mode==='legacy')await load([],{originals:undefined})
    if(mode==='duplicate')await load([main,{...main,question:'另一道同编号题'}])
    if(mode==='unconfirmed')await load([main],{sourceUnconfirmed:true})
    assert.match(find('.practice-detail').textContent,/本地变式/u)
    assert.equal(find('[data-testid=retest-original]'),null)
    if(mode==='legacy')assert.ok(byName(app,'换题复测'))
  })
}

test('an accepted supplement remains pending across a course switch before the journal catches up',async t=>{
  const app=await fixture(t)
  for(const id of ['甲','乙'])await add(app,id,teacher(2,quiz),learner(3,answer(2)))
  const gate=app.pause('甲','prompt')
  await click(byName(app,'补充批改'))
  const request=app.prompts[0].content[0].text
  assert.match(request,/^【补充批改 #2】/u)
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  await app.click('乙')
  assert.equal(byName(app,'补充批改')?.disabled,false)
  await app.click('甲')
  assert.equal(app.title(),'甲')
  assert.ok(byName(app,'等待补批')?.disabled)
  await add(app,'甲',learner(4,request))
  assert.ok(byName(app,'等待补批')?.disabled)
  await add(app,'甲',teacher(5,pass))
  assert.equal(byName(app,'等待补批'),undefined)
  assert.equal(app.shadow.querySelector('.record [data-grade]').textContent,'正确')
  assert.equal(app.prompts.length,1)
})

test('a late supplement acknowledgement cannot replace the next exercise receipt',async t=>{
  const app=await fixture(t)
  await add(app,'甲',teacher(2,quiz),learner(3,answer(2)))
  const old=app.pause('甲','prompt')
  await click(byName(app,'补充批改'))
  await app.click('乙')
  await add(app,'甲',learner(4,app.prompts[0].content[0].text),teacher(5,pass))
  await app.click('甲')
  const next=app.pause('甲','prompt')
  await click(byName(app,'下一题'))
  await act(async()=>next.resolve({ok:true,value:{accepted:true}}))
  await app.click('乙')
  await act(async()=>old.resolve({ok:true,value:{accepted:true}}))
  await app.click('甲')
  assert.equal(app.title(),'甲')
  assert.equal(app.prompts.length,2)
  const button=byName(app,'下一题')
  assert.ok(!button||button.disabled)
})

for(const [kind,graded] of [['practice',true],['teach',true],['teach',false]]){
  const label=graded?'下一题':'继续学习'
  test(kind+' keeps one accepted '+label+' request across a switch until the journal catches up',async t=>{
    const app=await fixture(t,{connection:{isLoopback:true,rpc:{async call(api,method,payload){
      if(payload.action==='list')return {ok:true,value:[]}
      return {ok:true,value:{kind,rows:[],attempts:[],mastery:[],passed:[]}}
    }}}})
    if(graded)for(const id of ['甲','乙'])await add(app,id,teacher(2,quiz),learner(3,answer(2)),teacher(4,pass))
    const gate=app.pause('甲','prompt')
    const advance=byName(app,label)
    assert.ok(advance&&!advance.disabled)
    if(kind==='practice')await act(async()=>{
      advance.closest('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))
    })
    else await click(advance)
    const request=app.prompts[0].content[0].text
    assert.match(request,/一道随堂题/u)
    await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
    await app.click('乙')
    assert.equal(byName(app,label)?.disabled,false)
    await app.click('甲')
    assert.equal(app.title(),'甲')
    function paused(){
      for(const name of ['下一题','继续学习']){
        const control=byName(app,name)
        assert.ok(!control||control.disabled,name)
      }
    }
    paused()
    const seq=graded?5:2
    await add(app,'甲',learner(seq,request))
    paused()
    await add(app,'甲',teacher(seq+1,'### 随堂题 · 简答\n后续练习'))
    assert.match(app.shadow.querySelector('[data-testid=question-dock]').textContent,/后续练习/u)
    assert.equal(app.prompts.length,1)
  })
}
