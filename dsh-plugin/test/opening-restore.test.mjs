import test from 'node:test'
import assert from 'node:assert/strict'
import {act} from 'react'
import {startClass} from '../src/session.js'
import {fixture} from './studio-fixture.mjs'

const initial='/learnharness 开课\n课程名："新学期"\n课程目录："DSHLearn/新学期"\n本次主题："加法"'
const opening=JSON.stringify(['lh-opening-v1','ws','C:/Synthetic','DSHLearn/新学期','开课','加法'])
const legacy=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','丙','chat'])
const text='只练一道题'
const saved=JSON.stringify({thought:text,format:'多选',formatFor:-1})

// startClass runs in Node, the shipped editor runs in the fixture's VM.
// Give both exactly the same synthetic browser storage.
async function launcher(t){
  const app=await fixture(t)
  const browser=window
  const previous=Object.getOwnPropertyDescriptor(browser,'localStorage')
  Object.defineProperty(browser,'localStorage',{value:app.localStorage,configurable:true})
  t.after(()=>{
    if(previous)Object.defineProperty(browser,'localStorage',previous)
    else Reflect.deleteProperty(browser,'localStorage')
  })
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const description='学习课堂'
  const ids=['乙','丙']
  const ctx={
    workspaces:{list:store(app.spaces)},
    sessions:{list:store({byId:{}}),async create(){return ids.shift()},
      async using(id,options,run){return run({binding:app.bindings.get(id)})}},
    modelDirectories:{directoryFor:()=>app.models},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name:'learnharness',description,modelInvocable:true}]}})}},
  }
  await act(async()=>{
    for(const id of ids)app.bindings.get(id).eventSource.publish({entries:[]})
    app.models.store.publish({routable:false})
  })
  const start=()=>act(async()=>startClass(ctx,{reserve:()=>app.view},app.spaces.items[0],initial,
    new AbortController().signal,()=>{},{checkWorkspace(){},description,synced:false}))
  const field=()=>app.shadow.querySelector('form.chat textarea')
  const multiple=()=>[...app.shadow.querySelectorAll('button')].find(b=>b.textContent.trim()==='多选')
  await start()
  assert.equal(app.view.id,'乙')
  assert.equal(app.prompts.length,0)
  const resume=async()=>{
    await act(async()=>app.models.store.publish({routable:true}))
    // An unexpected dispatch should fail on call count, not on fixture timeout.
    app.pause('丙','prompt').resolve({ok:true,value:{accepted:true}})
    await start()
    assert.equal(app.view.id,'丙')
  }
  return {...app,field,multiple,resume}
}

test('a configured model restores the unsubmitted opening and format from a discarded native session',async t=>{
  const app=await launcher(t)
  await act(async()=>{
    app.field().value=text
    app.field().dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  await act(async()=>app.multiple().click())
  const prior=app.localStorage.getItem(opening)
  assert.equal(JSON.parse(prior).thought,text)
  await app.resume()
  assert.equal(app.prompts.length,0)
  assert.equal(app.field().value||app.field().defaultValue,text)
  assert.equal(app.multiple().getAttribute('aria-pressed'),'true')
  assert.equal(app.localStorage.getItem(opening),prior)
})

for(const [label,key,raw] of [
  ['damaged opening',opening,'{截断的开场草稿'],
  ['empty stored opening',opening,''],
  ['v1 chat',legacy,JSON.stringify({thought:'旧稿优先'})],
  ['damaged v1 chat',legacy,'{截断的旧记录'],
]){
  test('model recovery protects '+label+' without rewriting either storage key',async t=>{
    const app=await launcher(t)
    if(key===legacy)app.localStorage.setItem(opening,saved)
    app.localStorage.setItem(key,raw)
    await app.resume()
    assert.equal(app.prompts.length,0)
    assert.equal(app.localStorage.getItem(key),raw)
    if(key===legacy)assert.equal(app.localStorage.getItem(opening),saved)
    if(label==='v1 chat')assert.equal(app.field().value||app.field().defaultValue,'旧稿优先')
    else assert.match(app.shadow.querySelector('[role=alert]').textContent,/旧草稿无法读取/u)
  })
}

test('unrelated drafts do not stop a clean new course from starting once',async t=>{
  const app=await launcher(t)
  const unrelated=['其他','C:/Other','另一目录/新学期','续学','减法'].map((value,index)=>{
    const parts=JSON.parse(opening)
    parts[index+1]=value
    return JSON.stringify(parts)
  })
  unrelated.push(legacy.replace('丙','乙'))
  for(const key of unrelated)app.localStorage.setItem(key,saved)
  await app.resume()
  assert.deepEqual(app.prompts.map(p=>p.content[0].text),[initial])
  for(const key of unrelated)assert.equal(app.localStorage.getItem(key),saved)
})
