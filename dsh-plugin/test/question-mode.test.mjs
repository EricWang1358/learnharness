import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {build} from 'esbuild'
import {parseHTML} from 'linkedom'
import React, {act} from 'react'
import {createRoot} from 'react-dom/client'
import {actionText,extractQuestion,notebook,project} from '../src/lesson.js'

const options='\nA. 甲\nB. 乙'
const single='### 随堂题 · 单选\n下列哪项不属于多选题？'+options
const multi='### 多选题\n哪些说法适用于单选题？'+options
const open='### 随堂题 · 简答\n比较下列两个多选题。'+options
const card=text=>({...extractQuestion(text),id:7})

test('Explicit modes win over conflicting words in the stem, including standalone titles',()=>{
  for(const header of ['### 随堂题 · 单选','### 单选题','【单选题】','**复测题（单选题）**']){
    const q=extractQuestion(header+'\n选择所有多选题中不止一项的反例？'+options)
    assert.equal(q.multiple,false,header)
    assert.deepEqual(q.choices.map(c=>c.letter),['A','B'])
  }
  for(const header of ['### 摸底题 · 多选','### 多选题','【多选题】','### **练习题 · 多选题**']){
    assert.equal(extractQuestion(header+'\r\n如何理解单选题？'+options).multiple,true,header)
  }
  assert.equal(extractQuestion('### 单选题：多选题中有哪些陷阱？'+options).stem,'多选题中有哪些陷阱？')
})

test('Open questions retain lettered lines verbatim; only unspecified modes infer from the stem',()=>{
  const body='下列多选题有什么共同点？'+options
  for(const header of ['### 随堂题 · 简答','### 简答题','### 复测题 · 自由作答','【自由作答题】','### 问题 · 问答']){
    const q=extractQuestion(header+'\n'+body)
    assert.equal(q.stem,body,header)
    assert.deepEqual(q.choices,[])
    assert.equal(q.multiple,false)
  }
  assert.equal(extractQuestion('### 练习题\n'+body).multiple,true)
  assert.equal(extractQuestion(body,true).multiple,true)
  assert.equal(extractQuestion('选哪个？'+options,true).multiple,false)
  const broken=card('### 多选题\n哪些成立？\nA. 一\nC. 三')
  assert.equal(broken.choices.length,0)
  assert.match(actionText('作答',broken,{thought:'缺少第二项'}),/思路：缺少第二项/u)
})

test('Submission rejects incompatible picks without changing valid text answers or multi-select order',()=>{
  const one=card(single), many=card(multi), text=card(open)
  for(const picks of [[],['A','B'],['A','A'],['C'],['A','C']])
    assert.throws(()=>actionText('作答',one,{picks,thought:'保留'}))
  assert.throws(()=>actionText('作答',many,{picks:['A','Z']}))
  assert.throws(()=>actionText('作答',many,{picks:[]}))
  assert.throws(()=>actionText('作答',text,{picks:['A'],thought:'保留'}))
  assert.throws(()=>actionText('作答',text,{thought:' '}))
  assert.match(actionText('作答',many,{picks:['B','A','A']}),/选择：A. 甲；B. 乙/u)
  assert.equal(actionText('作答',text,{thought:' 说明 '}),'【作答 #7】\n把握度：50%\n思路：说明')
})

test('Historical submitted answers remain verbatim when their cards are reclassified',()=>{
  const prior='【作答 #7】\n选择：A. 甲；B. 乙\n把握度：70%\n思路：当时选择两项'
  for(const text of [single,open]){
    const state=project([{id:7,who:'teacher',text},{id:8,who:'user',text:prior}])
    assert.equal(state.questions[0].answer,prior)
    assert.equal(state.questions[0].multiple,false)
    assert.ok(notebook('历史课',state).includes(prior.split('\n').slice(1).join('\n')))
  }
})

test('The real question dock blocks stale drafts and submits only deliberate replacements',async t=>{
  // Bundle the source in memory so this test does not read or replace client.js.
  const bridge='./src/desktop-bridge.jsx'
  const {outputFiles}=await build({
    absWorkingDir:import.meta.dirname+'/..',entryPoints:['src/question.jsx'],bundle:true,write:false,
    format:'cjs',jsx:'automatic',external:['react'],tsconfigRaw:{},
    alias:{'@/src/core':bridge,'@/components/ui/hint':bridge,'@/components/ui-effects/hooks':bridge,
      '@/components/ui-effects/primitives':bridge,'@/lib/utils':bridge,'@/components/ui/glyph-mark':'../components/ui/glyph-mark.tsx'},
  })
  const {window,document}=parseHTML('<html><body><div></div></body></html>')
  const globals={window,document,IS_REACT_ACT_ENVIRONMENT:true}
  const saved=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)])
  Object.assign(globalThis,globals)
  const bundle={exports:{}}
  const el=document.querySelector('div'),root=createRoot(el)
  t.after(async()=>{
    try{await act(async()=>root.unmount())}
    finally{
      for(const [name,d] of saved)if(d)Object.defineProperty(globalThis,name,d)
      else Reflect.deleteProperty(globalThis,name)
    }
  })
  runInNewContext(outputFiles[0].text,{module:bundle,require:createRequire(import.meta.url),window,document})
  const sent=[],updates=[]
  let draft
  const render=q=>root.render(React.createElement(bundle.exports.Question,{
    q,draft,send:text=>sent.push(text),update:change=>{updates.push(change);draft={...draft,...change};render(q)},
  }))
  const mount=async(text,picks)=>{
    draft={picks,thought:'原来的思路',confidence:70,dontKnow:false}
    await act(async()=>render(card(text)))
  }
  const find=s=>el.querySelector(s)
  const click=async s=>act(async()=>find(s).click())
  const submit=async()=>act(async()=>{find('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))})
  await mount(single,['A','B'])
  assert.match(find('[role=alert]').textContent,/A、B.*单选/u)
  assert.equal(el.querySelectorAll('[role=radio]').length,2)
  assert.equal(find('[aria-checked=true]'),null)
  assert.ok(find('[type=submit]').disabled)
  await submit()
  assert.deepEqual(sent,[])
  assert.deepEqual(updates,[])
  await click('[data-kbdrow="0"]')
  await click('[data-kbdrow="1"]')
  assert.equal(find('[role=alert]'),null)
  assert.equal(el.querySelectorAll('[aria-checked=true]').length,1)
  await submit()
  assert.equal(sent[0],'【作答 #7】\n选择：B. 乙\n把握度：70%\n思路：原来的思路')
  await mount(open,['A'])
  assert.equal(find('[role=radio],[role=checkbox]'),null)
  assert.match(find('[role=alert]').textContent,/文字作答/u)
  assert.ok(find('[type=submit]').disabled)
  await submit()
  assert.equal(sent.length,1)
  await click('[role=alert] button')
  await submit()
  assert.equal(sent[1],'【作答 #7】\n把握度：70%\n思路：原来的思路')
  await mount(multi,[])
  assert.equal(el.querySelectorAll('[role=checkbox]').length,2)
  await click('[data-kbdrow="1"]')
  await click('[data-kbdrow="0"]')
  await submit()
  assert.match(sent[2],/选择：A. 甲；B. 乙/u)
})
