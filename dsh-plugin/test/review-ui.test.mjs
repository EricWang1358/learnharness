import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {parseHTML} from 'linkedom'
import React, {act} from 'react'
import * as jsx from 'react/jsx-runtime'
import * as dom from 'react-dom/client'
import {apply} from '../index.js'

test('shipped classroom previews without writing, confirms, undoes and keeps versioned reviews',async t=>{
  // Give the shipped client a real document so createStudio mounts the shadow
  // root. Only the native dialog methods and DSH host services are simulated.
  const {window,document}=parseHTML('<!doctype html><html><body></body></html>')
  Object.defineProperty(document,'compatMode',{value:'CSS1Compat'})
  const create=document.createElement.bind(document)
  document.createElement=(tag,...args)=>{
    const el=create(tag,...args)
    if(tag==='dialog')Object.assign(el,{showModal(){this.open=true},close(){this.open=false}})
    return el
  }
  const globals={window,document,IS_REACT_ACT_ENVIRONMENT:true}
  const saved=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)])
  Object.assign(globalThis,globals)
  const disposers=[]
  t.after(async()=>{
    try {await act(async()=>{for(const dispose of disposers)dispose()})}
    finally {
      for(const [name,descriptor] of saved){
        if(descriptor)Object.defineProperty(globalThis,name,descriptor)
        else Reflect.deleteProperty(globalThis,name)
      }
    }
  })

  let plugin,main,provider
  const hostWindow={document,__ModuleLoader__:{load:p=>{plugin=p}},addEventListener(){},removeEventListener(){}}
  runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),{
    window:hostWindow,document,AbortController,setInterval,clearInterval,setTimeout,clearTimeout,console,
  })
  const client=plugin.factory(key=>({'react':React,'react/jsx-runtime':jsx,'react-dom/client':dom})[key])
  apply({skills:{registerProvider:make=>{provider=make()}}})
  const [{name,description,invocation:{modelInvocable}}]=await provider.list()
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const workspace={workspaceId:'ws',path:'C:/Synthetic',sessionIds:['s']}
  const intro='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题：""'
  const user=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
  const entries=[user(1,intro),{event:{seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 简答\n2+3？'}}}},
    user(3,'【我还不会 #2】')]
  const prompts=[],calls=[]
  const binding={
    session:{...store({openState:'open',pendingSubmissions:[]}),prompt:text=>prompts.push(text)},
    eventSource:store({entries,hasMore:false}),
  }
  const first={serial:7,action:'pending',time:1000,question:'2+3？',alternate:'正方形有几条边？',answer:'四条'}
  const other={...first,serial:8,question:'3+6？',alternate:'三角形有几条边？',answer:'三条'}
  let value={id:'course',version:'v1',rows:[],mastery:[],passed:[2],corrections:[first,other],
    noteRecovery:{note:'same',progress:'older'}}
  async function call(api,method,payload){
    calls.push({api,method,...payload})
    if(payload.action==='review-decision'){
      value={...value,version:'v'+calls.length,
        passed:payload.decision==='correct'?[]:[2],
        corrections:value.corrections.map(r=>r.serial===payload.serial?
          {...r,serial:r.serial+10,action:payload.decision}:r)}
    }
    return {ok:true,value}
  }
  client.apply({
    effect:install=>{const dispose=install();if(dispose)disposers.push(dispose)},
    sidebarRightTabs:{register(){}},
    slots:{inject:(_,install)=>install(),register:spec=>{if(spec.name==='main')main=spec.inject()}},
    workspaces:{list:store({phase:'ready',state:'idle',items:[workspace]})},
    sessions:{list:store({byId:{s:{id:'s',title:'学习课堂 · 数学'}}}),
      using:(_,opts,run)=>run({binding}),retain:()=>({ready:Promise.resolve(binding),release(){}})},
    modelDirectories:{directoryFor:()=>({store:store({routable:true,groups:[]}),load:async()=>{}})},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name,description,modelInvocable}]}})}},
    connection:{isLoopback:true,rpc:{call}},
  })
  await act(async()=>main.startLesson(workspace,intro,new AbortController().signal,()=>{},{sessionId:'s',inline:true}))
  const root=document.querySelector('dialog').firstElementChild.shadowRoot
  const click=async label=>{
    const button=[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label)
    assert.ok(button&&!button.disabled,label)
    button.closest('details')?.setAttribute('open','')
    await act(async()=>button.click())
  }
  const grade=()=>root.querySelector('.record [data-grade]').textContent
  await click('查看学习记录')
  assert.match([...root.querySelectorAll('p[role=status]')].map(p=>p.textContent).join(' '),
    /课堂笔记文件的修改时间未变.*学习进度文件的修改时间比上次更早.*已核对/u)
  const preview=root.querySelector('[aria-label="核对历史复测"]')
  for(const text of [first.question,first.alternate,first.answer])assert.ok(preview.textContent.includes(text))
  assert.equal(grade(),'复测通过')
  await click('订正为待复测')
  await click('取消')
  await click('订正为待复测')
  assert.deepEqual(calls.map(c=>c.action),['view'])
  await click('确认恢复待复测')
  assert.equal(grade(),'待复测')
  await click('撤销订正')
  assert.equal(calls.length,2)
  await click('确认恢复为通过')
  assert.equal(grade(),'复测通过')
  await click('保留通过')
  assert.doesNotMatch(preview.textContent,/待核对/u)
  const request={api:'/api',method:'learnharness/sync',action:'review-decision',courseId:'course',includeGradeCards:true,
    workspaceId:'ws',workspacePath:workspace.path,sessionId:'s',directory:'DSHLearn/数学'}
  assert.deepEqual(calls.slice(1),[
    {...request,version:'v1',serial:7,decision:'correct'},
    {...request,version:'v2',serial:17,decision:'undo'},
    {...request,version:'v3',serial:8,decision:'keep'},
  ])
  assert.deepEqual(prompts,[])
})
