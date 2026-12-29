import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {parseHTML} from 'linkedom'
import React,{act} from 'react'
import * as dom from 'react-dom/client'
import * as jsx from 'react/jsx-runtime'
import {apply} from '../index.js'

const script=readFileSync(new URL('../client.js',import.meta.url),'utf8')
const start=id=>'/learnharness 续学\n课程名："'+id+'"\n课程目录："DSHLearn/'+id+'"\n本次主题：""'
function store(value){
  const listeners=new Set()
  return {
    getSnapshot:()=>value,
    subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    publish(change){value={...value,...change};for(const fn of listeners)fn()},
  }
}

// The real shipped studio and its shadow DOM. The native host deliberately
// completes reads and retained bindings after their caller has cancelled.
export async function fixture(t,{timers={},connection,viaLauncher=false,locks}={}){
  const {window,document}=parseHTML('<!doctype html><html><body></body></html>')
  Object.defineProperty(document,'compatMode',{value:'CSS1Compat'})
  const create=document.createElement.bind(document)
  document.createElement=(tag,...rest)=>{
    const el=create(tag,...rest)
    if(tag==='dialog')Object.assign(el,{showModal(){this.open=true},close(){this.open=false}})
    return el
  }
  const globals={window,document,IS_REACT_ACT_ENVIRONMENT:true}
  const prior=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)])
  Object.assign(globalThis,globals)
  const cleanup=[],retained=[],opened=[]
  t.after(async()=>{
    try{
      await act(async()=>{for(const dispose of cleanup)dispose()})
      assert.ok(retained.every(h=>h.releases===1),'every active and pending hold is released exactly once')
    }finally{
      for(const [key,saved] of prior)if(saved)Object.defineProperty(globalThis,key,saved)
      else Reflect.deleteProperty(globalThis,key)
    }
  })
  let plugin,main,Launcher,provider
  const storage=new Map()
  const localStorage={
    getItem:key=>storage.get(key)??null,
    setItem:(key,value)=>storage.set(key,String(value)),
    removeItem:key=>storage.delete(key),
  }
  const host={document,localStorage,__ModuleLoader__:{load:p=>{plugin=p}},addEventListener(){},removeEventListener(){}}
  if(locks)host.navigator={locks}
  runInNewContext(script,{window:host,document,console,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,...timers})
  const client=plugin.factory(key=>({'react':React,'react/jsx-runtime':jsx,'react-dom/client':dom})[key])
  apply({skills:{registerProvider:make=>{provider=make()}}})
  const [{name,description,invocation:{modelInvocable}}]=await provider.list()
  const ids=['甲','乙','丙']
  const workspace={workspaceId:'ws',path:'C:/Synthetic',sessionIds:ids}
  const spaces={phase:'ready',state:'idle',items:[workspace],archivedSessionIds:[]}
  const prompts=[],waits=new Map()
  const bindings=new Map(ids.map(id=>[id,{
    session:{
      ...store({openState:'open',pendingSubmissions:[]}),
      async prompt(content,mode,signal){
        prompts.push({id,content,mode,signal})
        const gate=waits.get('prompt'+id)
        waits.delete('prompt'+id)
        if(!gate)throw Error('意外的课堂提交')
        return gate.promise
      },
    },
    eventSource:store({entries:[{event:{seq:1,type:'user/message',data:{source:{kind:'user'},content:start(id)}}}],hasMore:false}),
  }]))
  function pause(id,at='read'){
    const gate=Promise.withResolvers()
    waits.set(at+id,gate)
    return gate
  }
  const models={store:store({routable:true,status:'ready',groups:[],current:{provider:'test',model:'offline'}}),load:async()=>{}}
  const ctx={
    connection,
    effect:install=>{const dispose=install();if(dispose)cleanup.push(dispose)},
    sidebarRightTabs:{register(){}},
    slots:{inject:(_,fn)=>fn(),register(spec,Component){
      if(spec.name==='main'){main=spec.inject();Launcher=Component}
    }},
    workspaces:{list:store(spaces)},
    sessions:{
      list:store({byId:Object.fromEntries(ids.map(id=>[id,{id,title:'学习课堂 · '+id}]))}),
      async using(id,{signal},run){
        const gate=waits.get('read'+id)
        if(gate){waits.delete('read'+id);gate.signal=signal;await gate.promise}
        return run({binding:bindings.get(id)})
      },
      retain(id){
        const gate=waits.get('ready'+id)
        waits.delete('ready'+id)
        const held={id,releases:0}
        retained.push(held)
        return {ready:gate?gate.promise.then(other=>bindings.get(other??id)):Promise.resolve(bindings.get(id)),
          release(){held.releases++}}
      },
    },
    uiWorkspace:{openSession:id=>opened.push(id),whenAccess:(_,action,run)=>run()},
    modelDirectories:{directoryFor:()=>models},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name,description,modelInvocable}]}})}},
  }
  client.apply(ctx)
  async function open(id,fromLauncher=false){
    let view
    if(fromLauncher){
      const mount=document.body.appendChild(create('div'))
      const root=dom.createRoot(mount)
      cleanup.push(()=>root.unmount())
      await act(async()=>root.render(React.createElement(Launcher,{
        ...main,useWorkspaces:select=>select(spaces),useWorkspaceAccess:()=>true,renderFactorySlot:()=>null,
      })))
      const recent=[...mount.querySelectorAll('ul[aria-label="最近上课"] button')]
        .find(button=>button.querySelector('.lh-row-label')?.textContent===id)
      assert.ok(recent&&!recent.disabled,'the main slot must offer the requested recent course')
      await act(async()=>recent.click())
    }else{
      await act(async()=>main.startLesson(workspace,start(id),new AbortController().signal,
        (_,v)=>{view=v},{sessionId:id,inline:true}))
    }
    const shadow=document.querySelector('dialog:last-of-type')?.firstElementChild?.shadowRoot
    assert.ok(shadow,'the shipped client must mount a classroom dialog')
    const click=async name=>act(async()=>[...shadow.querySelectorAll('.courses button')]
      .find(button=>button.querySelector('strong').textContent===name).click())
    return {view,shadow,click,title:()=>shadow.querySelector('header h1')?.textContent}
  }
  const first=await open('甲',viaLauncher)
  assert.equal(first.title(),'甲')
  return {...first,open,pause,opened,spaces,retained,bindings,prompts,models,localStorage}
}
