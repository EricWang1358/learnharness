import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'
import {messages} from '../src/lesson.js'
import {imageFiles,imageIssue,imageLimits,splitOptions} from '../src/lesson-images.js'
import {planLongImage} from '../src/long-image.js'

const shot=(name='试卷.png',type='image/png')=>new File(['local-only'],name,{type})
const dispatch=(el,type,props={})=>el.dispatchEvent(Object.assign(new window.Event(type,{bubbles:true,cancelable:true}),props))
const eventFor=content=>({event:{seq:2,type:'user/message',data:{source:{kind:'user'},content}}})
const press=button=>act(async()=>{assert.ok(button&&!button.disabled);button.click()})
const bytes=file=>Buffer.from('pixels:'+file.name).toString('base64')

async function classroom(t,{limits,readGate,decodeGate}={}){
  const active=new Map(),reads=[],crops=[]
  let id=0,aborted=0,closed=0
  class FileReader{
    async readAsDataURL(file){
      reads.push(file)
      if(readGate)await readGate.promise
      if(this.cancelled)return
      this.result='data:'+file.type+';base64,'+bytes(file)
      this.onload()
      this.onloadend()
    }
    abort(){this.cancelled=true;aborted++;this.onabort();this.onloadend()}
  }
  const app=await fixture(t,{timers:{
    File,FileReader,URL:{
      createObjectURL(file){const url='blob:test/'+(++id);active.set(url,file);return url},
      revokeObjectURL(url){assert.ok(active.delete(url))},
    },
    createImageBitmap:async()=>{
      if(decodeGate)await decodeGate.promise
      return {width:960,height:12000,close(){closed++}}
    },
  }})
  const create=document.createElement.bind(document)
  document.createElement=(tag,...args)=>tag==='canvas'?{
    getContext:()=>({drawImage(_source,...coords){crops.push(coords)}}),
    toBlob:(callback,type)=>callback(new Blob(['cropped'],{type})),
  }:create(tag,...args)
  if(limits)app.bindings.get('甲').session.projections={faceOf:key=>{
    assert.equal(key,'imageLimits')
    return {getSnapshot:()=>limits}
  }}
  const find=selector=>app.shadow.querySelector(selector)
  const all=selector=>[...app.shadow.querySelectorAll(selector)]
  const field=()=>find('form.chat textarea')
  const type=text=>act(async()=>{field().value=text;dispatch(field(),'input')})
  const submit=()=>act(async()=>dispatch(find('form.chat'),'submit'))
  const click=label=>press(all('button').find(b=>b.textContent===label))
  const add=async(files,mode='pick')=>{
    await act(async()=>{
      if(mode==='paste')return void dispatch(field(),'paste',{clipboardData:{files}})
      if(mode==='drop')return void dispatch(field(),'drop',{dataTransfer:{files}})
      const input=find('form.chat input[type=file]')
      Object.defineProperty(input,'files',{value:files,configurable:true})
      dispatch(input,'change')
    })
  }
  const load=async(width=960,height=12000,index=0)=>act(async()=>{
    const img=all('.image-thumb img')[index]
    Object.defineProperties(img,{naturalWidth:{value:width},naturalHeight:{value:height}})
    dispatch(img,'load')
  })
  return {...app,switchTo:app.click,active,reads,crops,find,all,field,type,submit,click,add,load,aborted:()=>aborted,closed:()=>closed}
}

test('a source consumes only the remaining host slots and preserves both ends of the long image',()=>{
  const item={file:shot(),width:960,height:12000}
  const limits=imageLimits({})
  assert.equal(splitOptions(item,[item],limits).count,7)
  const files=[item,{file:shot('other.png')}]
  const budget={...limits,maxImagesPerMessage:3}
  const {count,options}=splitOptions(item,files,budget)
  assert.equal(count,2)
  const panels=planLongImage(item.width,item.height,options)
  assert.equal(panels[0].y,0)
  assert.equal(panels.at(-1).y+panels.at(-1).height,12000)
  assert.ok(panels.every(p=>p.outputHeight<=2000))
  assert.equal(splitOptions({...item,file:shot('test.gif','image/gif')},[],limits).count,0)
  assert.match(imageIssue(files,{...limits,maxMessageImageBytes:15}),/总大小/)
  assert.match(imageIssue(files,{...limits,maxImagePixels:256}),/尺寸/)
  assert.match(imageIssue(files,{...limits,maxImageBytes:5}),/单张/)
  const split={...item,parts:[shot('01.png'),shot('02.png')]}
  assert.deepEqual(imageFiles([split]).map(f=>f.name),['01.png','02.png'])
})

test('local preview, cancellation and restoring the original never dispatch and leave the text untouched',async t=>{
  const h=await classroom(t)
  await h.type('第 4 题的思路？')
  const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲','chat'])
  const draft=h.localStorage.getItem(key)
  await h.add([shot()],'paste')
  await h.submit()
  assert.equal(h.prompts.length,0,'cannot send before the preview loads')
  await h.load()
  await h.click('长图 · 可分段')
  await h.click('原始尺寸')
  assert.ok(h.find('.image-pages[data-full-size]'))
  await h.click('适应宽度')
  await h.click('分为 7 段')
  assert.equal(h.all('.image-pages img').length,7)
  assert.equal(h.crops.length,7)
  assert.equal(h.closed(),1)
  await h.click('取消')
  assert.equal(h.active.size,1)
  await h.click('长图 · 可分段')
  await h.click('分为 7 段')
  await h.click('确认分段')
  await h.click('已分 7 段')
  await h.click('原图')
  await h.click('使用原图')
  assert.equal(h.find('.image-thumb span').textContent,'长图 · 可分段')
  await press(h.find('button[aria-label="移除 试卷.png"]'))
  assert.equal(h.active.size,0)
  assert.equal(h.field().value,'第 4 题的思路？')
  assert.equal(h.localStorage.getItem(key),draft)
  assert.equal(h.prompts.length,0)
  assert.equal(h.reads.length,0)
})

test('a drop outside the editor cannot reach the underlying DSH document or replace the classroom',async t=>{
  const h=await classroom(t)
  const dialog=document.querySelector('dialog')
  const seen=[]
  for(const name of ['drop','paste'])document.addEventListener(name,()=>seen.push(name))
  const files=[shot()]
  assert.equal(dispatch(dialog,'drop',{dataTransfer:{files}}),false)
  dispatch(dialog,'paste',{clipboardData:{files}})
  assert.deepEqual(seen,[])
  dispatch(dialog,'paste',{clipboardData:{files:[]}})
  assert.deepEqual(seen,['paste'])
  assert.equal(h.active.size,0)
})

test('only explicit send encodes the selected panels in order and only the text reaches classroom projection',async t=>{
  const h=await classroom(t,{limits:{maxImagesPerMessage:3}})
  await h.add([shot(),shot('图例.jpg','image/jpeg')],'drop')
  await h.load()
  await h.load(480,320,1)
  await h.click('长图 · 可分段')
  await h.click('分为 2 段')
  await h.click('确认分段')
  await h.type('按顺序讲一下')
  assert.equal(h.reads.length,0)
  assert.equal(h.prompts.length,0)
  const gate=h.pause('甲','prompt')
  await h.submit()
  assert.equal(h.prompts.length,1)
  const {content,mode,id}=h.prompts[0]
  assert.equal(id,'甲')
  assert.equal(mode,'queue')
  assert.deepEqual(structuredClone(content),[
    {type:'text',text:'按顺序讲一下'},
    ...[shot('试卷-01.png'),shot('试卷-02.png'),shot('图例.jpg','image/jpeg')].map(file=>({
      type:'image',mediaType:file.type,data:bytes(file),name:file.name,
    })),
  ])
  const {rows}=messages([eventFor(content)])
  assert.deepEqual(rows.map(r=>r.text),['按顺序讲一下'])
  assert.doesNotMatch(JSON.stringify(rows),/试卷|图例|pixels|base64/)
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  assert.equal(h.field().value,'')
  assert.equal(h.active.size,0)
})

test('an image-only question shows its caption and host rejection preserves both attachment and next edit',async t=>{
  const h=await classroom(t)
  const file=shot()
  await h.add([file])
  await h.load()
  const gate=h.pause('甲','prompt')
  await h.submit()
  assert.equal(h.prompts[0].content[0].text,h.field().getAttribute('placeholder'))
  assert.equal(h.prompts[0].content[1].data,bytes(file))
  await act(async()=>gate.resolve({ok:false,error:{code:'session/attachment-invalid',details:{reason:'MODEL_DOES_NOT_SUPPORT_IMAGES'}}}))
  assert.match(h.find('[role=alert]').textContent,/模型不支持图片/)
  assert.ok(h.find('.image-thumb'))
  await h.type('重点讲第 2 题')
  const again=h.pause('甲','prompt')
  await h.submit()
  await h.type('下一条草稿')
  await act(async()=>again.resolve({ok:true,value:{accepted:true}}))
  assert.equal(h.prompts.length,2)
  assert.equal(h.prompts[1].content[0].text,'重点讲第 2 题')
  assert.equal(h.active.size,0)
  assert.equal(h.field().value,'下一条草稿')
})

test('invalid and oversized files cannot replace a valid selection or bypass host limits',async t=>{
  const h=await classroom(t,{limits:{maxImagesPerMessage:1,maxImagePixels:12000}})
  await h.add([shot('bad.svg','image/svg+xml')])
  assert.match(h.find('.image-error').textContent,/PNG/)
  await h.add([shot()])
  await h.load()
  assert.match(h.find('.image-error').textContent,/尺寸/)
  assert.equal(h.active.size,0)
  await h.add([shot('small.png')])
  await h.load(100,100)
  await h.add([shot('other.png')])
  assert.match(h.find('.image-error').textContent,/最多可发 1 张/)
  assert.equal(h.active.size,1)
  assert.equal(h.active.values().next().value.name,'small.png')
  assert.equal(h.prompts.length,0)
})

test('leaving a classroom aborts encoding, drops local previews and restores only the original text on return',async t=>{
  const readGate=Promise.withResolvers()
  const h=await classroom(t,{readGate})
  await h.type('原课程的问题')
  await h.add([shot()])
  await h.load()
  await h.submit()
  assert.equal(h.reads.length,1)
  await h.switchTo('乙')
  assert.equal(h.title(),'乙')
  assert.equal(h.active.size,0)
  assert.equal(h.aborted(),1)
  await act(async()=>readGate.resolve())
  assert.equal(h.prompts.length,0)
  assert.equal(h.field().value,'')
  await h.switchTo('甲')
  assert.equal(h.field().value||h.field().defaultValue,'原课程的问题')
  assert.equal(h.find('.image-thumb'),null)
})

for(const change of ['draft','model'])test('a '+change+' change during image encoding requires a fresh confirmation',async t=>{
  const readGate=Promise.withResolvers()
  const h=await classroom(t,{readGate})
  await h.type('原问题')
  await h.add([shot()])
  await h.load()
  await h.submit()
  assert.equal(h.reads.length,1)
  if(change==='draft')await h.type('新问题')
  else await act(async()=>h.models.store.publish({current:{provider:'test',model:'new'}}))
  await act(async()=>readGate.resolve())
  assert.equal(h.prompts.length,0)
  assert.ok(h.find('.image-thumb'))
  assert.match(h.find('[role=alert]').textContent,change==='draft'?/草稿/:/模型/)
  assert.equal(h.field().value,change==='draft'?'新问题':'原问题')
})

test('a separate lesson shortcut never borrows the chat attachment or consumes its text',async t=>{
  const h=await classroom(t)
  await h.type('待确认')
  await h.add([shot()])
  await h.load()
  const gate=h.pause('甲','prompt')
  await h.click('换个例子')
  assert.deepEqual(Array.from(h.prompts[0].content,p=>p.type),['text'])
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  assert.ok(h.find('.image-thumb'))
  assert.equal(h.field().value,'待确认')
  assert.equal(h.reads.length,0)
})

test('cancelling while the browser decodes a screenshot never swaps a late split into the editor',async t=>{
  const decodeGate=Promise.withResolvers()
  const h=await classroom(t,{decodeGate})
  await h.add([shot()])
  await h.load()
  await h.click('长图 · 可分段')
  await h.click('分为 7 段')
  await h.click('取消')
  await act(async()=>decodeGate.resolve())
  assert.equal(h.closed(),1)
  assert.equal(h.crops.length,0)
  assert.equal(h.find('.image-thumb span').textContent,'长图 · 可分段')
  assert.equal(h.prompts.length,0)
})
