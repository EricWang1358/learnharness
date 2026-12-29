import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {identifyActiveLesson,recent,startClass} from '../src/session.js'
import {fixture} from './studio-fixture.mjs'

const original='DSHLearn/甲'
const replacement='新目录/甲'
const hint=JSON.stringify(['learnharness-v1','ws','C:/Synthetic','甲'])
const chat=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲','chat'])
const answer=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const opening=directory=>'/learnharness 续学\n课程名："甲"\n课程目录：'+JSON.stringify(directory)+'\n本次主题：""'
const store=value=>({getSnapshot:()=>value})

// Write the draft in the shipped editor. Replay the launcher's public
// session and workspace snapshots against that same synthetic browser.
async function setup(t,mode='stored'){
  const app=await fixture(t)
  if(mode==='answer'){
    const journal=app.bindings.get('甲').eventSource
    const question={event:{seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'}}}}
    await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,question]}))
    await act(async()=>app.shadow.querySelector('[aria-label="A 5"]').click())
  }else{
    const field=app.shadow.querySelector('form.chat textarea')
    const write=app.localStorage.setItem
    if(mode==='memory')app.localStorage.setItem=(key,value)=>{
      if(key===chat)throw Error('storage unavailable')
      write(key,value)
    }
    await act(async()=>{field.value='上次的学习目标';field.dispatchEvent(new window.Event('input',{bubbles:true}))})
    app.localStorage.setItem=write
  }
  await act(async()=>app.view.discard())
  const browser=window
  const prior=Object.getOwnPropertyDescriptor(browser,'localStorage')
  Object.defineProperty(browser,'localStorage',{value:app.localStorage,configurable:true})
  t.after(()=>{
    if(prior)Object.defineProperty(browser,'localStorage',prior)
    else Reflect.deleteProperty(browser,'localStorage')
  })
  const read=key=>app.localStorage.getItem(key)
  const draft=mode==='answer'?answer:chat
  const saved=read(draft)
  const workspace=app.spaces.items[0]
  if(mode==='memory')assert.ok(app.view.hasUnsavedOpening(workspace,'甲',{directory:original}))
  else if(mode==='answer'){
    assert.equal(read(chat),null)
    assert.deepEqual(JSON.parse(saved).picks,['A'])
  }else assert.equal(JSON.parse(saved).thought,'上次的学习目标')
  const item={id:'甲',title:'学习课堂 · 甲',updatedAt:100}
  const description='学习课堂'
  const binding=app.bindings.get(item.id)
  const ctx={
    workspaces:{list:store(app.spaces)},
    sessions:{list:store({byId:{甲:item}}),async create(){return item.id},async using(id,options,run){
      assert.equal(id,item.id)
      return run({binding})
    }},
    modelDirectories:{directoryFor:()=>app.models},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name:'learnharness',description,modelInvocable:true}]}})}},
  }
  const shown=[]
  const studio={reserve:()=>({closed:()=>false,discard(){},hasUnsavedOpening:app.view.hasUnsavedOpening,
    show:info=>shown.push(info.meta.directory)})}
  const list=()=>recent(ctx,workspace)
  const launch=([row]=list())=>startClass(ctx,studio,workspace,opening(row.directory||original),
    new AbortController().signal,id=>shown.push(id),{checkWorkspace(){},description,
      sessionId:row.sessionId,directoryKnown:!!row.directory})
  function publish(directory){
    item.updatedAt++
    binding.eventSource.publish({entries:directory?[{event:{seq:1,type:'user/message',
      data:{source:{kind:'user'},content:opening(directory)}}}]:[]})
  }
  function create(listed){
    item.blank=true
    if(!listed)workspace.sessionIds=[]
    publish()
    return startClass(ctx,studio,workspace,opening(replacement).replace('续学','开课'),
      new AbortController().signal,id=>shown.push(id),{checkWorkspace(){},description})
  }
  return {app,read,saved,draft,list,launch,publish,shown,create,
    identify:()=>identifyActiveLesson(ctx,workspace,item.id,new AbortController().signal)}
}

test('an empty journal cannot detach a v1 draft from its original directory',async t=>{
  const {app,read,saved,list,launch,publish,shown,identify}=await setup(t)
  publish()
  await assert.rejects(launch(),/核对/)
  assert.deepEqual(list(),[])
  publish(replacement)
  assert.equal(list()[0].directory,original)
  assert.equal(await identify(),undefined)
  await assert.rejects(launch(),/目录/)
  // A stale title-only row can also be clicked before the picker refreshes.
  await assert.rejects(launch([{sessionId:'甲'}]),/目录/)
  assert.deepEqual(shown,[])
  assert.equal(read(chat),saved)
  assert.equal(JSON.parse(read(hint)).directory,original)
  publish(original)
  await launch()
  assert.deepEqual(shown,[original,'甲'])
  assert.equal(read(chat),saved)
  assert.equal(app.prompts.length,0)
})

for(const mode of ['stored','memory','unlisted','answer']){
  test('a blank id reused by a different directory must preserve the previous draft, '+mode,async t=>{
    const {app,read,saved,draft,shown,create}=await setup(t,mode)
    await assert.rejects(create(mode!=='unlisted'),/目录/)
    assert.equal(read(draft),saved)
    assert.equal(JSON.parse(read(hint)).directory,original)
    assert.deepEqual(shown,[])
    assert.equal(app.prompts.length,0)
  })
}

for(const cached of [{course:'甲'},{unverifiedAt:1}]){
  test('a legacy hint without a directory still recovers the verified non-default root '+JSON.stringify(cached),async t=>{
    const {app,read,saved,launch,publish,shown}=await setup(t)
    app.localStorage.setItem(hint,JSON.stringify(cached))
    publish(replacement)
    await launch()
    assert.deepEqual(shown,[replacement,'甲'])
    assert.equal(JSON.parse(read(hint)).directory,replacement)
    assert.equal(read(chat),saved)
    assert.equal(app.prompts.length,0)
  })
}

for(const changed of [false,true]){
  test('a stale sidebar row respects a directory learned by another window, '+(changed?'rebound':'unchanged'),async t=>{
    const app=await fixture(t)
    const other=await app.open('乙')
    const field=other.shadow.querySelector('form.chat textarea')
    await act(async()=>{field.value='只给乙原目录的消息';field.dispatchEvent(new window.Event('input',{bubbles:true}))})
    await act(async()=>other.view.discard())
    const cache=hint.replace('甲','乙'),draft=chat.replace('甲','乙')
    const saved=app.localStorage.getItem(draft)
    assert.equal(JSON.parse(saved).thought,'只给乙原目录的消息')
    // The first view has no subscription to the other window's storage or
    // journal. Its row only knew the title at the time it was rendered.
    const row=[...app.shadow.querySelectorAll('.courses strong')].find(el=>el.textContent==='乙')
    assert.equal(row.getAttribute('title'),null)
    const content=opening(changed?replacement:original).replaceAll('甲','乙')
    await act(async()=>app.bindings.get('乙').eventSource.publish({entries:[
      {event:{seq:1,type:'user/message',data:{source:{kind:'user'},content}}},
    ]}))
    await app.click('乙')
    assert.equal(app.view.id,changed?'甲':'乙')
    assert.deepEqual(app.opened,changed?[]:['乙'])
    assert.equal(app.localStorage.getItem(draft),saved)
    assert.equal(JSON.parse(app.localStorage.getItem(cache)).directory,'DSHLearn/乙')
    assert.equal(app.prompts.length,0)
  })
}
