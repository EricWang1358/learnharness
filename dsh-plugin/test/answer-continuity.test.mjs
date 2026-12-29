import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {draftCard,openDraft} from '../src/draft.js'
import {extractQuestion,project} from '../src/lesson.js'
import {lessonProjection} from '../sync/plugin.mjs'
import {fixture} from './studio-fixture.mjs'

const quiz='### 随堂题 · 多选\n选出低于一半的把握度。\nA. 把握度：30%\nB. 把握度：70%\nC. 把握度：0%'
const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const hint='能举一个例子吗？'
const long='先列式，再逐一检查。'.repeat(700)+'我认为答案是 A 和 C。'
const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const learner=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})

test('only the answer field can declare confidence, including v1, CRLF and text answers',()=>{
  const grade=text=>project([{who:'teacher',id:2,text:quiz},{who:'user',id:3,text}]).questions[0].confidence
  const choice='选择：A. 把握度：30%；C. 把握度：0%'
  for(const n of [0,30,42,50,70,90,100]){
    const field='把握度：'+n+'%'
    for(const start of ['【作答 #2】\n','【作答 #2】 ','【作答 #2】\r\n'+choice+'\r\n']){
      assert.equal(grade(start+field+'\n思路：举例\n把握度：10%'),String(n))
    }
  }
  for(const body of [choice,'思路：把握度：70%',choice+'\n思路：引用示例\n把握度：30%','把握度：120%'])
    assert.equal(grade('【作答 #2】\n'+body),undefined)
})

async function lesson(t,{pickFirst=true}={}){
  const app=await fixture(t)
  const journal=app.bindings.get('甲').eventSource
  const entries=()=>journal.getSnapshot().entries
  const add=(...rows)=>act(async()=>journal.publish({entries:[...entries(),...rows]}))
  const find=selector=>app.shadow.querySelector(selector)
  const click=selector=>act(async()=>find(selector).click())
  const pick=i=>click('.quiz [data-kbdrow="'+i+'"]')
  const read=()=>JSON.parse(app.localStorage.getItem(key))
  app.localStorage.setItem(key,JSON.stringify({thought:long,confidence:90,question:hint}))
  await add(teacher(2,quiz))
  if(pickFirst)await pick(0)
  async function submit(scope){
    const gate=app.pause('甲','prompt')
    await act(async()=>find(scope+' form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
    const text=app.prompts.at(-1).content[0].text
    return {text,settle:ok=>act(async()=>gate.resolve(ok?{ok:true,value:{accepted:true}}:{ok:false}))}
  }
  return {...app,add,entries,find,click,pick,read,submit}
}

test('the selected label cannot overwrite the slider in the answered card or shared evidence',async t=>{
  const c=await lesson(t)
  await c.pick(2)
  const answer=await c.submit('.quiz')
  assert.match(answer.text,/选择：A\. 把握度：30%；C\. 把握度：0%\n把握度：90%/u)
  await answer.settle(true)
  await c.add(learner(3,answer.text),teacher(4,'### 批改 · 正确\n选项正确。'))
  const snap=lessonProjection('甲',c.entries().map(row=>row.event))
  assert.equal(c.find('[data-testid="answered-confidence"]').textContent,'90%')
  assert.equal(snap.attempts[0].confidence,90)
  assert.equal(snap.mastery.at(-1).confidence,90)
})

for(const pickFirst of [true,false])for(const accepted of [true,false]){
  test((pickFirst?'bound':'unbound v1')+' draft edited during a follow-up '+(accepted?'retires only the confirmed prompt':'keeps an unconfirmed prompt'),async t=>{
    const c=await lesson(t,{pickFirst})
    const before=c.localStorage.getItem(key)
    await c.click('.quiz .quiz-actions button')
    const request=await c.submit('.discussion')
    assert.ok(request.text.endsWith(hint))
    assert.equal(c.localStorage.getItem(key),before)
    await c.pick(2)
    await request.settle(accepted)
    if(accepted)await c.add(learner(3,request.text),teacher(4,'比如三成。'))
    await c.click('[aria-label="关闭课堂"]')
    const {shadow}=await c.open('甲')
    assert.deepEqual(c.read().picks,pickFirst?['A','C']:['C'])
    assert.equal(c.read().confidence,90)
    assert.equal(c.read().thought,long)
    await act(async()=>shadow.querySelector('.quiz .quiz-actions button').click())
    assert.equal(shadow.querySelector('.discussion textarea').defaultValue,accepted?'':hint)
    assert.equal(c.prompts.length,1)
  })
}

function local(t) {
  const prior=Object.getOwnPropertyDescriptor(globalThis,'window')
  const data=new Map()
  const store={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}
  globalThis.window={localStorage:store}
  t.after(()=>prior?Object.defineProperty(globalThis,'window',prior):Reflect.deleteProperty(globalThis,'window'))
  const fresh=()=>{
    data.set(key,JSON.stringify({question:hint,card:'original',confidence:70}))
    return openDraft(key)
  }
  return {data,store,fresh}
}

test('an unbound v1 follow-up can carry only into the checked exercise without a draft repair',t=>{
  const {data}=local(t)
  const q={...extractQuestion(quiz),id:2}
  const card=draftCard(q)
  for(const mode of ['same','unchecked','unbound','rewritten','picks','unknown','text','retyped','external']){
    const old={question:hint,thought:long,confidence:90}
    if(mode==='picks')old.picks=['A']
    if(mode==='unknown')old.dontKnow=true
    const checked=mode==='text'?draftCard({...q,choices:[],multiple:false}):card
    data.set(key,JSON.stringify(old))
    const slot=openDraft(key),sent=slot.getSnapshot()
    if(mode!=='unchecked')assert.ok(slot.ready(sent,mode==='unbound'?undefined:checked))
    const edited=mode==='unbound'?undefined:mode==='rewritten'?draftCard({...q,stem:'替换了题干'}):checked
    slot.edit({confidence:70},edited)
    if(mode==='retyped')slot.edit({question:hint},edited)
    if(mode==='external')openDraft(key).edit({thought:'另一窗口'})
    const before=data.get(key)
    slot.finish(sent,'question')
    const saved=JSON.parse(data.get(key))
    assert.equal(saved.confidence,70)
    assert.equal(saved.card,edited)
    assert.equal(saved.question,mode==='same'?'':hint,mode)
    if(mode!=='same')assert.equal(data.get(key),before,mode)
  }
})

test('only uninterrupted local edits to other fields carry a follow-up acknowledgement',t=>{
  const {data,fresh}=local(t)
  const slot=fresh(),sent=slot.getSnapshot()
  slot.edit({thought:long})
  slot.edit({confidence:90})
  slot.edit({picks:['A','C']})
  slot.finish(sent,'question')
  const result=JSON.parse(data.get(key))
  assert.equal(result.question,'')
  assert.equal(result.thought,long)
  assert.equal(result.confidence,90)
  assert.deepEqual(result.picks,['A','C'])
})

test('a new prompt, undo, replacement card or another window breaks the acknowledgement chain',t=>{
  const {data,fresh}=local(t)
  for(const mode of ['typed','undo','same-text','card','external','merged','conflict']){
    const slot=fresh(),sent=slot.getSnapshot()
    slot.edit({thought:'新想法'})
    if(mode==='typed'||mode==='undo')slot.edit({question:'新问题'})
    if(mode==='undo'||mode==='same-text')slot.edit({question:hint})
    if(mode==='card')slot.edit({picks:['B']},'replacement')
    if(['external','merged','conflict'].includes(mode))openDraft(key).edit({confidence:90})
    if(mode==='merged')slot.edit({thought:'再补充'})
    if(mode==='conflict')slot.edit({confidence:30})
    const before=data.get(key)
    const visible=slot.getSnapshot()
    slot.finish(sent,'question')
    assert.equal(data.get(key),before,mode)
    assert.equal(slot.getSnapshot(),visible,mode)
    assert.equal(slot.getSnapshot().value.question,mode==='typed'?'新问题':hint,mode)
  }
})

test('a late follow-up never rewrites a malformed or unsaved revision',t=>{
  const {data,fresh,store}=local(t)
  const broken=JSON.stringify({question:hint,confidence:'无法解析'})
  data.set(key,broken)
  const damaged=openDraft(key)
  damaged.finish(damaged.getSnapshot(),'question')
  assert.equal(data.get(key),broken)
  const slot=fresh(),sent=slot.getSnapshot()
  slot.edit({thought:'已保存'})
  const before=data.get(key)
  store.setItem=()=>{throw Error('full')}
  slot.edit({thought:'尚未保存'})
  slot.finish(sent,'question')
  assert.equal(data.get(key),before)
  assert.equal(slot.getSnapshot().value.question,hint)
  assert.equal(slot.getSnapshot().value.thought,'尚未保存')
})
