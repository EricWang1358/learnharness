import test from 'node:test'
import assert from 'node:assert/strict'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'
import {courseFromText} from '../src/lesson.js'
import {messageFor,openingRequest,serializeTopic} from '../src/lesson-flow.js'

const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲','chat'])
const topic='第一行\u2028第二段\u2029保留 $& 和 "引号"'
const initial='/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题：""'
const event=type=>new window.Event(type,{bubbles:true,cancelable:true})
const click=node=>act(async()=>{assert.ok(node && !node.disabled);node.click()})
const submit=form=>act(async()=>form.dispatchEvent(event('submit')))
const byText=(scope,text)=>[...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===text)

test('first requests remain readable by the legacy single-line parser after pasted Unicode breaks',()=>{
  const mixed=topic+'\n下一行\r\n\\u2028'
  const encoded=serializeTopic(mixed)
  assert.doesNotMatch(encoded,/[\r\n\u2028\u2029]/u)
  assert.equal(JSON.parse(encoded),mixed)
  const setup=openingRequest(initial,mixed)
  assert.equal(courseFromText(setup).topic,mixed)
  const follow=messageFor({setup,thought:topic,format:'单选'})
  assert.equal(follow.split('\n').length,4)
  const parsed=courseFromText(follow)
  assert.ok(parsed.topic.startsWith(mixed+'\n'+topic+'\n'))
  assert.match(parsed.topic,/单选/)
  assert.equal(parsed.directory,'DSHLearn/甲')
})

// Mount the shipped window in its unsent first-turn state. Keep the native
// journal empty until after acknowledgement, just like a delayed DSH update.
async function unsent(t,rename) {
  const app=await fixture(t)
  const {eventSource,session}=app.bindings.get('甲')
  if (rename) session.rename=rename
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const description='学习课堂'
  const ctx={
    workspaces:{list:store(app.spaces)},
    sessions:{list:store({byId:{}})},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name:'learnharness',description,modelInvocable:true}]}})}},
  }
  app.localStorage.setItem(key,JSON.stringify({thought:topic}))
  await act(async()=>eventSource.publish({entries:[]}))
  await act(async()=>app.view.show({
    ctx,workspace:app.spaces.items[0],sessionId:'甲',initial,action:'续学',topic:'',
    description,meta:courseFromText(initial),models:app.models,
  }))
  return app
}

for (const [host,rename] of [
  ['without rename',undefined],
  ['throwing synchronously',()=>{throw Error('旧宿主不支持重命名')}],
  ['rejecting asynchronously',async()=>{throw Error('会话标题暂不可用')}],
  ['returning void',()=>{}],
  ['never settling',()=>new Promise(()=>{})],
]) {
  test('an accepted first turn retires its chat draft exactly once on hosts '+host,async t=>{
    const app=await unsent(t,rename)
    const form=()=>app.shadow.querySelector('form.chat')
    const gate=app.pause('甲','prompt')
    await click(byText(app.shadow,'单选'))
    await submit(form())
    assert.equal(app.prompts.length,1)
    const field=form().querySelector('textarea')
    assert.ok(field.getAttributeNames().some(name=>name.toLowerCase()==='readonly'),field.outerHTML)
    await act(async()=>{field.value='迟到的输入';field.dispatchEvent(event('input'))})
    const request=courseFromText(app.prompts[0].content[0].text)
    assert.ok(request.topic.startsWith(topic+'\n'))
    assert.match(request.topic,/单选/)
    assert.equal(JSON.parse(app.localStorage.getItem(key)).thought,topic)
    await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
    assert.equal(app.shadow.querySelector('[role=alert]'),null)
    assert.equal(app.localStorage.getItem(key),null)
    assert.doesNotMatch(form().textContent,/继续学习/)
    await submit(form())
    assert.equal(app.prompts.length,1)
  })
}

test('an unsent opening and its format survive a fresh blank session without crossing directories',async t=>{
  const app=await unsent(t)
  app.localStorage.removeItem(key)
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const ctx={workspaces:{list:store(app.spaces)},sessions:{list:store({byId:{}})}}
  async function open(id,dir,subject=''){
    await act(async()=>app.bindings.get(id).eventSource.publish({entries:[]}))
    const text=openingRequest(initial.replace('DSHLearn/甲',dir),subject)
    await act(async()=>app.view.show({ctx,workspace:app.spaces.items[0],sessionId:id,initial:text,
      action:'续学',topic:'',description:'学习课堂',meta:courseFromText(text),models:app.models}))
  }
  const input=()=>app.shadow.querySelector('form.chat textarea')
  await open('甲','DSHLearn/甲')
  await act(async()=>{input().value=topic;input().dispatchEvent(event('input'))})
  await click(byText(app.shadow,'多选'))
  const opening=JSON.stringify(['lh-opening-v1','ws','C:/Synthetic','DSHLearn/甲','续学',''])
  assert.equal(JSON.parse(app.localStorage.getItem(opening))?.thought,topic)
  await open('乙','另一目录/甲')
  assert.equal(input().value,'')
  assert.equal(byText(app.shadow,'多选').getAttribute('aria-pressed'),'false')
  await open('乙','DSHLearn/甲','另一主题')
  assert.equal(input().value,'')
  assert.equal(byText(app.shadow,'多选').getAttribute('aria-pressed'),'false')
  await open('丙','DSHLearn/甲')
  assert.equal(JSON.parse(app.localStorage.getItem(opening))?.thought,topic)
  assert.equal(byText(app.shadow,'多选').getAttribute('aria-pressed'),'true')
  assert.equal(input().value||input().defaultValue,topic)
  assert.equal(app.prompts.length,0)
})

for (const saved of [null,'{旧草稿无法解码',JSON.stringify({thought:'原来写到这里'})]) {
  test('launcher prefill keeps '+(saved===null?'the exact multiline topic':'the original '+(saved.startsWith('{"')?'v1 draft':'damaged draft')),async t=>{
    const connection={isLoopback:true,rpc:{async call(_,method,payload) {
      if (payload.action==='view') return {ok:true,value:{rows:[],mastery:[],passed:[]}}
      assert.equal(payload.action,'list')
      return {ok:true,value:{failures:[],retryIds:[],courses:[
        {id:'1',title:'原课堂',directory:'DSHLearn/甲',channels:['plugin'],kind:'teach'},
      ]}}
    }}}
    const app=await fixture(t,{viaLauncher:true,connection})
    await act(async()=>document.querySelector('dialog').dispatchEvent(event('cancel')))
    if (saved!==null) app.localStorage.setItem(key,saved)
    const home=document.querySelector('.lh-classroom')
    await click(home.querySelector('[aria-label="工作区列表"] button'))
    await click(home.querySelector('[aria-label="课程列表"] button'))
    await click(byText(home,'指定本次主题（选填）'))
    const field=home.querySelector('[name=topic]')
    await act(async()=>{field.value=topic;field.dispatchEvent(event('input'))})
    await submit(home.querySelector('form.lh-action-panel'))
    assert.deepEqual(app.opened,['甲','甲'])
    assert.equal(app.prompts.length,0)
    if (saved===null) assert.equal(JSON.parse(app.localStorage.getItem(key)).thought,topic)
    else assert.equal(app.localStorage.getItem(key),saved)
  })
}
