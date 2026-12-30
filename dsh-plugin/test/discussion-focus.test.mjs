import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {realpathSync} from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {runInNewContext} from 'node:vm'
import {build} from 'esbuild'
import {browserAliases} from '../src/build-aliases.mjs'
import {parseHTML} from 'linkedom'
import {act} from 'react'
import {createRoot} from 'react-dom/client'

test('Discussion wraps focus only over the classroom and returns it after each close',async t=>{
  const {outputFiles,metafile}=await build({
    absWorkingDir:import.meta.dirname+'/..',entryPoints:['src/studio.jsx'],bundle:true,write:false,
    format:'cjs',jsx:'automatic',external:['react'],tsconfigRaw:{},loader:{'.css':'text'},
    alias:browserAliases,metafile:true,
  })
  const pluginRoot=path.resolve(import.meta.dirname,'..')
  const icons=Object.keys(metafile.inputs).filter(file=>file.includes('node_modules/lucide-react/'))
  const pinned=realpathSync(path.resolve(pluginRoot,'node_modules/lucide-react'))+path.sep
  assert.ok(icons.length && icons.every(file=>realpathSync(path.resolve(pluginRoot,file)).startsWith(pinned)))
  const {window,document}=parseHTML('<!doctype html><html><body></body></html>')
  Object.defineProperty(document,'compatMode',{value:'CSS1Compat'})
  // Linkedom has neither native focus traversal nor a viewport. Track focus
  // inside the real studio shadow root, honoring inert during restoration.
  let active,studio
  const create=document.createElement.bind(document)
  document.createElement=(tag,...args)=>{
    const el=create(tag,...args)
    if(tag==='dialog')Object.assign(el,{showModal(){},close(){}})
    el.focus=()=>{if(!el.closest('[inert]'))active=el}
    return el
  }
  const listeners=new Set()
  const media={matches:true,addEventListener:(type,fn)=>listeners.add(fn),removeEventListener:(type,fn)=>listeners.delete(fn)}
  const globals={window,document,IS_REACT_ACT_ENVIRONMENT:true}
  const saved=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)])
  Object.assign(globalThis,globals)
  Object.defineProperty(document.defaultView,'matchMedia',{configurable:true,value:query=>{
    assert.equal(query,'(max-width:920px)')
    return media
  }})
  t.after(async()=>{
    try{await act(async()=>studio?.dispose())}
    finally{
      Reflect.deleteProperty(document.defaultView,'matchMedia')
      for(const [key,d] of saved)if(d)Object.defineProperty(globalThis,key,d)
      else Reflect.deleteProperty(globalThis,key)
    }
  })
  const bundle={exports:{}}
  const host={document,addEventListener(){},removeEventListener(){},
    localStorage:{getItem:key=>key.includes('lh-draft-v1')?'{"question":"请解释一下"}':null}}
  runInNewContext(outputFiles[0].text,{module:bundle,require:createRequire(import.meta.url),
    window:host,document,AbortController,setTimeout,clearTimeout})
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const workspace={workspaceId:'ws',path:'C:/Synthetic',sessionIds:['s']}
  const entries=[{event:{seq:1,type:'assistant/message',data:{message:{content:'### 随堂题 · 简答\n2+3？'}}}}]
  let notify,native={openState:'open',pendingSubmissions:[]}
  const session={getSnapshot:()=>native,subscribe:fn=>{notify=fn;return ()=>{}}}
  const binding={session,eventSource:store({entries,hasMore:false})}
  const ctx={workspaces:{list:store({phase:'ready',state:'idle',items:[workspace]})},
    sessions:{list:store({byId:{}}),retain:()=>({ready:Promise.resolve(binding),release(){}})}}
  studio=bundle.exports.createStudio(ctx,()=>({createRoot}))
  const models={store:store({routable:true,groups:[]}),load:async()=>{}}
  const meta={course:'数学',directory:'DSHLearn/数学'}
  await act(async()=>studio.reserve('数学',true).show({ctx,workspace,sessionId:'s',models,meta}))
  const root=document.querySelector('dialog').firstElementChild.shadowRoot
  Object.defineProperty(root,'activeElement',{get:()=>active})
  const find=selector=>root.querySelector(selector)
  const trigger=[...root.querySelectorAll('.quiz button')].find(el=>el.textContent==='先问老师')
  const resize=matches=>act(async()=>{media.matches=matches;for(const sync of listeners)sync()})
  const key=async(el,key,options={})=>{
    const event=Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key,...options})
    await act(async()=>{el.focus();el.dispatchEvent(event)})
    return event.defaultPrevented
  }
  await act(async()=>trigger.click())
  assert.ok(find('.discussion[aria-modal=true][role=dialog][aria-label="先问老师"]'))
  assert.equal(find('.discussion .question-context .prose').textContent,'2+3？')
  assert.ok(find('.desk[inert]')&&find('aside[inert]'))
  const field=find('.discussion textarea'),first=find('.discussion .bar button'),resume=find('.discussion .actions button')
  assert.ok(active===field)
  const send=find('.discussion .primary')
  assert.equal(send.disabled,false)
  assert.equal(await key(send,'Tab'),true)
  assert.ok(active===first)
  send.focus()
  await act(async()=>{native={...native,pendingSubmissions:[{}]};notify()})
  assert.ok(send.disabled&&active===field)
  assert.equal(await key(first,'Tab'),false)
  assert.equal(await key(resume,'Tab'),false)
  const busyLast=[...root.querySelectorAll('.discussion button')].find(el=>el.textContent==='查看 DSH')
  assert.equal(await key(busyLast,'Tab'),true)
  assert.ok(active===first)
  assert.equal(await key(first,'Tab',{shiftKey:true}),true)
  assert.ok(active===busyLast)
  assert.equal(await key(resume,'Escape',{isComposing:true}),false)
  await resize(false)
  assert.equal(find('[inert],.discussion[aria-modal]'),null)
  assert.equal(find('.discussion .question-context'),null)
  assert.equal(await key(first,'Tab',{shiftKey:true}),false)
  trigger.focus()
  assert.ok(active===trigger)
  await resize(true)
  assert.ok(active===field)
  assert.equal(field.defaultValue,'请解释一下')
  assert.equal(await key(first,'Escape'),true)
  for(const selector of ['.discussion .bar button','.discussion .actions button']){
    assert.ok(active===trigger)
    assert.equal(listeners.size,0)
    await act(async()=>trigger.click())
    assert.equal(listeners.size,1)
    await act(async()=>find(selector).click())
  }
  assert.ok(active===trigger)
  assert.equal(find('[inert],.discussion'),null)
  assert.equal(listeners.size,0)
})
