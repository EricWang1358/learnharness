import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const choice='### 随堂题 · 单选\n每排七颗，四排共多少颗？\nA. 11\nB. 28'
const text='### 随堂题 · 简答\n每排七颗，四排共多少颗？'
const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])

async function question(t,content,legacy=false) {
  const app=await fixture(t)
  if(legacy)app.localStorage.setItem(key,JSON.stringify({
    thought:'四乘七等于二十八',confidence:70,picks:content===choice?['B']:[]
  }))
  const {eventSource}=app.bindings.get('甲')
  const teacher={event:{seq:2,type:'assistant/message',data:{message:{content}}}}
  await act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,teacher]}))
  const find=selector=>app.shadow.querySelector(selector)
  const click=selector=>act(async()=>find(selector).click())
  const press=(el,key,modifiers={})=>act(async()=>{
    const event=Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key,...modifiers})
    if(el.matches('textarea,input')){
      // ReactDOM loaded before LinkeDOM, so notify the legacy input adapter.
      el.attachEvent=el.detachEvent=()=>{}
      el.dispatchEvent(new window.Event('focusin',{bubbles:true}))
      el.dispatchEvent(event)
    }else{
      // LinkeDOM does not propagate composed events out of the shadow root.
      document.dispatchEvent(Object.assign(event,{composedPath:()=>[el]}))
    }
  })
  return {...app,find,click,press}
}

test('choosing a directory allows submission without promoting the option to a host command',async t=>{
  const {find,click,prompts,pause}=await question(t,'### 随堂题 · 单选\n哪个是系统日志通常所在的顶级目录？\nA. /var\nB. /opt')
  await click('.quiz [data-kbdrow="0"]')
  const gate=pause('甲','prompt')
  await act(async()=>find('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.equal(prompts.length,1)
  assert.match(prompts[0].content[0].text,/选择：A\. `\/var`/u)
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
})

test('a short answer cannot turn into a request to mark it unknown via a stray digit',async t=>{
  const {find,click,press,prompts,pause}=await question(t,text,true)
  await click('.draft-review button:last-of-type')
  assert.equal(find('.draft-review'),null)
  await press(find('.journal'),'1')
  assert.equal(find('.dont-know').getAttribute('aria-pressed'),'false')
  const gate=pause('甲','prompt')
  await press(find('#lh-answer'),'Enter')
  assert.equal(prompts[0].content[0].text,'【作答 #2】\n把握度：70%\n思路：四乘七等于二十八')
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
})

test('the non-option digit cannot silently acknowledge a legacy choice draft',async t=>{
  const {find,press,localStorage,click}=await question(t,choice,true)
  assert.ok(find('.draft-review'))
  const before=localStorage.getItem(key)
  await press(find('.journal'),'3')
  assert.equal(localStorage.getItem(key),before)
  assert.ok(find('.draft-review'))
  await click('.dont-know')
  assert.equal(find('.draft-review'),null)
  assert.equal(find('.dont-know').getAttribute('aria-pressed'),'true')
})

test('Alt+Enter, newlines and IME confirmation leave the choice unsubmitted',async t=>{
  const {find,click,press,prompts,pause}=await question(t,choice)
  await click('.quiz [data-kbdrow="1"]')
  const field=find('#lh-answer')
  for(const mod of [{isComposing:true},{keyCode:229},{repeat:true},{shiftKey:true},{altKey:true}])
    await press(field,'Enter',mod)
  assert.equal(prompts.length,0)
  const gate=pause('甲','prompt')
  await press(field,'Enter',{ctrlKey:true})
  assert.equal(prompts.length,1)
  assert.match(prompts[0].content[0].text,/选择：B\. 28/u)
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
})

test('the focused confidence slider respects modified and composing keys like the question rows',async t=>{
  const {find,press}=await question(t,choice)
  const slider=find('.rail input')
  const value=()=>find('[data-testid="confidence-value"]').textContent
  assert.equal(value(),'50%')
  for(const mod of [{altKey:true},{ctrlKey:true},{metaKey:true},{shiftKey:true},{isComposing:true},{keyCode:229}]){
    await press(slider,'ArrowLeft',mod)
    assert.equal(value(),'50%',JSON.stringify(mod))
  }
  await press(slider,'ArrowRight')
  assert.equal(value(),'70%')
  await press(slider,'Home')
  assert.equal(value(),'0%')
})
