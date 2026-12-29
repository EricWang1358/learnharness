import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const data={today:'2024-03-12',zone:'Asia/Shanghai',ignored:0,hours:[
  {day:'2024-02-29',hour:9,channel:'desktop',total:8,correct:5,ungraded:1},
  {day:'2024-03-02',hour:10,channel:'plugin',total:3,correct:2,ungraded:1},
  {day:'2024-03-02',hour:11,channel:'desktop',total:2,correct:1,ungraded:0},
]}
async function setup(t,load){
  const connection={isLoopback:true,rpc:{async call(api,name,payload,signal){
    if(payload.action==='view')return {ok:true,value:{rows:[],mastery:[],passed:[]}}
    assert.equal(payload.action,'learning-heatmap')
    assert.equal(payload.workspaceId,'ws')
    return {ok:true,value:await load(signal)}
  }}}
  const app=await fixture(t,{connection})
  const find=selector=>app.shadow.querySelector(selector)
  const click=async selector=>act(async()=>find(selector).click())
  const button=async text=>act(async()=>[...app.shadow.querySelectorAll('.lhm button')].find(el=>el.textContent===text).click())
  const total=()=>find('[data-testid="heatmap-total"]')?.textContent
  const selected=()=>find('[data-testid="heatmap-day-total"]')?.textContent
  return {app,find,click,button,total,selected}
}

function pointer(target,type,options={}){
  return act(async()=>{
    target.dispatchEvent(Object.assign(new window.Event(type,{bubbles:true}),{
      pointerId:1,pointerType:'mouse',isPrimary:true,button:0,clientX:160,clientY:130,...options,
    }))
  })
}

function prepareMap(map){
  // LinkeDOM has no layout or pointer capture. Send captured events to the SVG.
  map.setPointerCapture=()=>{}
  map.getBoundingClientRect=()=>({width:650,height:420,left:0,top:0})
}

test('the shipped classroom keeps the same session and date through sources, hours and all three views',async t=>{
  const {app,find,click,button,total,selected}=await setup(t,()=>data)
  await click('[data-testid="dsh-heatmap"]')
  assert.equal(find('.hm-window').open,true)
  assert.equal(find('.hm-month').querySelectorAll('[data-date]').length,31)
  assert.equal(find('.hm-map'),null)
  assert.equal(find('.hm-summary').children.length,3)
  assert.equal(find('.hm-month button[aria-pressed=true]').dataset.date,'2024-03-02')
  assert.equal(find('.hm-hour-title span').textContent,'峰值 10:00 · 3 次')
  assert.deepEqual([...find('.hm-grade .hm-bar').children].map(n=>n.style.flexGrow),['3','1','1'])
  assert.deepEqual([...find('.hm-source .hm-bar').children].map(n=>n.style.flexGrow),['2','3'])
  assert.equal(total(),'5')
  await click('.hm-hours button:nth-child(11)')
  assert.equal(find('.hm-source b').textContent,'0')
  assert.equal(find('.hm-source .hm-keys div:last-child b').textContent,'3')
  assert.equal(find('.hm-source .hm-bar').children.length,1)
  assert.deepEqual([...find('.hm-grade .hm-bar').children].map(n=>n.style.flexGrow),['2','1'])
  await button('Main')
  assert.equal(selected(),'2')
  assert.equal(total(),'2')
  await button('DSH')
  assert.equal(selected(),'3')
  await button('全部')
  await button('年览')
  assert.equal(total(),'13')
  assert.equal(find('.hm-year').querySelectorAll('[data-date]').length,366)
  await click('[data-date="2024-02-29"]')
  await button('月历')
  assert.equal(total(),'8')
  assert.equal(selected(),'8')
  await button('立体')
  assert.equal(find('.hm-picked').dataset.day,'2024-02-29')
  await button('今天')
  assert.equal(selected(),'0')
  assert.equal(total(),'5')
  await click('[aria-label="关闭学习热力图"]')
  assert.equal(find('.lhm'),null)
  assert.equal(app.title(),'甲')
  assert.deepEqual(app.prompts,[])
})

test('the in-lesson workspace picker keeps the chart, view, source and pinned day without switching lessons',async t=>{
  const calls=[]
  const pending=Promise.withResolvers()
  let stale
  const app=await fixture(t,{connection:{isLoopback:true,rpc:{async call(api,name,payload,signal){
    if(payload.action==='view')return {ok:true,value:{rows:[],mastery:[],passed:[]}}
    calls.push(payload)
    if(payload.action==='learning-heatmap-all')
      return {ok:true,value:{...data,unavailable:1,hours:[...data.hours,{...data.hours[2],total:6}]}}
    if(payload.workspaceId==='other'){
      stale=signal
      return pending.promise
    }
    return {ok:true,value:data}
  }}}})
  app.spaces.items.push({workspaceId:'other',title:'另一门课',path:'C:/Other',sessionIds:[]})
  app.spaces.items.push({workspaceId:'named-all',title:'全部工作区',path:'C:/Study/全部工作区',sessionIds:[]})
  const find=selector=>app.shadow.querySelector(selector)
  const click=selector=>act(async()=>find(selector).click())
  await click('[data-testid=dsh-heatmap]')
  const select=find('.hm-space select')
  assert.ok(select)
  assert.deepEqual([...select.options].map(o=>o.textContent),['全部工作区','C:/Synthetic','另一门课','C:/Study/全部工作区'])
  const choose=value=>act(async()=>{
    const option=[...select.options].find(o=>o.value===value)
    assert.ok(option)
    option.selected=true
    assert.equal(select.value,value)
    select.dispatchEvent(new window.Event('change',{bubbles:true}))
  })
  assert.equal(calls.length,1)
  assert.equal(calls[0].workspaceId,'ws')
  await click('.hm-tabs[aria-label="视图"] button:nth-child(2)')
  await click('.hm-tabs[aria-label="原课堂"] button:nth-child(2)')
  await click('.hm-hours button:nth-child(12)')
  await choose('')
  assert.deepEqual({...calls[1]},{action:'learning-heatmap-all'})
  assert.equal(find('[data-testid=heatmap-total]').textContent,'8')
  assert.equal(find('.hm-picked').dataset.day,'2024-03-02')
  assert.equal(find('.hm-hours button[aria-pressed=true]').dataset.count,'8')
  assert.match(find('.hm-notice').textContent,/1 个工作区/u)
  assert.equal(find('.hm-choose'),null)
  Object.defineProperty(find('.hm-book'),'offsetHeight',{value:612})
  await choose('other')
  assert.equal(calls.at(-1).workspacePath,'C:/Other')
  assert.equal(find('.hm-book').style.minHeight,'612px')
  assert.ok(!find('[data-testid=heatmap-total]'),'must not display previous totals while switching')
  await choose('ws')
  assert.equal(calls.at(-1).workspaceId,'ws')
  assert.equal(stale.aborted,true)
  await act(async()=>pending.resolve({ok:true,value:{...data,hours:[]}}))
  assert.equal(find('[data-testid=heatmap-total]').textContent,'2')
  assert.equal(find('.hm-notice'),null)
  await click('[aria-label="关闭学习热力图"]')
  assert.equal(app.title(),'甲')
  assert.deepEqual(app.prompts,[])
})

test('a stalled transport cannot disable retry or overwrite a later heatmap',async t=>{
  const pending=Promise.withResolvers()
  let first,deadline
  const {find,click,total,button}=await setup(t,signal=>{
    if(first)return data
    first=signal
    return pending.promise
  })
  const schedule=window.setTimeout
  t.mock.method(window,'setTimeout',(fn,ms,...args)=>{
    if(ms===15000){deadline=fn;return}
    return schedule(fn,ms,...args)
  })
  await click('[data-testid=dsh-heatmap]')
  assert.ok(find('.hm-refresh').disabled)
  await act(async()=>deadline())
  assert.ok(first.aborted)
  assert.ok(!find('.hm-refresh').disabled)
  await button('重试')
  assert.equal(total(),'5')
  await act(async()=>pending.resolve({...data,hours:[]}))
  assert.equal(total(),'5')
})

test('a closed heatmap aborts a slow read, a retry recovers and an obsolete reply cannot win',async t=>{
  const pending=Promise.withResolvers()
  let first,reads=0
  const {click,find,total,button}=await setup(t,signal=>{
    if(++reads===1){first=signal;return pending.promise}
    if(reads===2)throw Error('internal diagnostic')
    return data
  })
  await click('[data-testid="dsh-heatmap"]')
  await click('[aria-label="关闭学习热力图"]')
  assert.equal(first.aborted,true)
  await click('[data-testid="dsh-heatmap"]')
  assert.ok(find('.hm-notice'))
  assert.ok(!find('.hm-notice').textContent.includes('internal diagnostic'))
  await button('重试')
  assert.equal(total(),'5')
  await act(async()=>pending.resolve({...data,hours:[]}))
  assert.equal(total(),'5')
})

test('glass tiles have distinct heights and preview a day without replacing the pinned hour',async t=>{
  const {find,click,button,total,selected}=await setup(t,()=>({...data,hours:[
    ...data.hours,{day:'2024-03-04',hour:14,channel:'desktop',total:1,correct:1,ungraded:0},
  ]}))
  await click('[data-testid="dsh-heatmap"]')
  await button('立体')
  const map=find('.hm-map')
  prepareMap(map)
  const tile=d=>find('.hm-block[data-day="2024-03-'+d+'"]')
  const details=()=>find('.hm-details').dataset
  const height=d=>Number(tile(d).dataset.height)
  assert.ok(height('02')>height('04')&&height('04')>0)
  assert.equal(height('01'),0)
  assert.equal(tile('01').querySelector('.hm-glass-side'),null)
  for(const d of ['02','04']){
    assert.ok(tile(d).querySelector('.hm-glass-top'))
    assert.ok(tile(d).querySelector('.hm-glass-side'))
    assert.ok(tile(d).querySelector('.hm-volume'))
  }
  await click('.hm-hours button:nth-child(11)')
  const hour=()=>find('.hm-hours button[aria-pressed=true]')
  assert.equal(hour().dataset.count,'3')
  await pointer(tile('04'),'pointerover')
  await pointer(tile('04'),'pointermove')
  assert.equal(details().preview,'true')
  assert.equal(details().date,'2024-03-04')
  assert.equal(selected(),'1')
  assert.equal(hour(),null)
  assert.equal(find('.hm-hour-title span').textContent,'峰值 14:00 · 1 次')
  assert.equal(find('.hm-source b').textContent,'1')
  assert.equal(total(),'6')
  await pointer(tile('04'),'pointerout',{relatedTarget:null})
  assert.notEqual(details().preview,'true')
  assert.equal(details().date,'2024-03-02')
  assert.equal(selected(),'5')
  assert.equal(hour().dataset.count,'3')
  assert.equal(find('.hm-source b').textContent,'0')

  await pointer(tile('13'),'pointerover')
  await pointer(tile('13'),'pointermove')
  assert.notEqual(details().preview,'true')
  assert.equal(details().date,'2024-03-02')
  await pointer(tile('13'),'pointerout',{relatedTarget:map})
  await pointer(tile('04'),'pointerover')
  await pointer(tile('04'),'pointerdown')
  await pointer(map,'pointerup')
  await pointer(tile('04'),'pointerout',{relatedTarget:map})
  assert.equal(find('.hm-picked').dataset.day,'2024-03-04')
  assert.equal(details().date,'2024-03-04')
  assert.notEqual(details().preview,'true')
  assert.equal(hour(),null)
  await button('月历')
  assert.equal(find('.hm-month button[aria-pressed=true]').dataset.date,'2024-03-04')
})

test('crossing a tile gap keeps the preview continuous and the original selection visible',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {find,click,button}=await setup(t,()=>data)
  await click('[data-testid="dsh-heatmap"]')
  await button('立体')
  const map=find('.hm-map')
  prepareMap(map)
  const tile=d=>find('.hm-block[data-day="2024-03-'+d+'"]')
  const pinned=find('.hm-picked')
  const expected=d=>{
    assert.equal(find('.hm-details').dataset.date,'2024-03-'+d)
    assert.equal(find('.hm-preview'),d==='02'?null:tile(d))
    assert.equal(find('.hm-picked'),pinned)
  }
  const css=readFileSync(new URL('../src/learning-heatmap.css',import.meta.url),'utf8')
  assert.doesNotMatch(css,/\.hm-map:has\(\.hm-preview\)[^{]*\.hm-picked/)
  await pointer(tile('04'),'pointerover')
  for(const [from,to] of [['04','05'],['05','04']]){
    await pointer(tile(from),'pointerout',{relatedTarget:map})
    await pointer(map,'pointerover')
    await pointer(map,'pointermove')
    await act(async()=>t.mock.timers.tick(60))
    expected(from)
    await pointer(tile(to),'pointermove')
    await act(async()=>t.mock.timers.tick(300))
    expected(to)
  }
  await pointer(map,'pointermove')
  await act(async()=>t.mock.timers.tick(300))
  expected('02')
  await pointer(tile('04'),'pointermove')
  await pointer(map,'pointermove')
  await pointer(tile('05'),'pointerdown')
  await pointer(map,'pointerup')
  await act(async()=>t.mock.timers.tick(300))
  assert.equal(find('.hm-picked'),tile('05'))
  assert.equal(find('.hm-details').dataset.date,'2024-03-05')
  t.mock.timers.reset()
})

test('changing elevation or cancelling a drag never pins the day under the pointer',async t=>{
  const {find,click,button,selected}=await setup(t,()=>data)
  await click('[data-testid="dsh-heatmap"]')
  await button('立体')
  const map=find('.hm-map')
  prepareMap(map)
  const empty=()=>find('.hm-block[data-day="2024-03-06"]')
  const elevation=()=>Number(map.dataset.elevation)
  assert.equal(elevation(),70)
  await pointer(empty(),'pointerover')
  await pointer(empty(),'pointermove')
  assert.equal(selected(),'0')
  await pointer(empty(),'pointerdown')
  await pointer(map,'pointercancel')
  await pointer(map,'pointerup')
  assert.equal(find('.hm-details').dataset.date,'2024-03-02')
  assert.equal(selected(),'5')
  const limits=[]
  for(const clientY of [-800,1000]){
    await pointer(empty(),'pointerdown')
    await pointer(map,'pointermove',{clientY})
    await pointer(map,'pointerup',{clientY})
    limits.push(elevation())
    assert.equal(find('.hm-picked').dataset.day,'2024-03-02')
    assert.equal(selected(),'5')
    await click('[aria-label="复位视角"]')
    assert.equal(elevation(),70)
  }
  assert.deepEqual(limits.sort((a,b)=>a-b),[65,78])
})

test('the overhead calendar follows a drag or keyboard rotation without selecting or duplicating dates',async t=>{
  const {find,click,button,selected}=await setup(t,()=>data)
  await click('[data-testid="dsh-heatmap"]')
  assert.equal(find('.hm-month button[data-date="2024-03-13"]').disabled,true)
  await button('立体')
  const map=find('.hm-map')
  assert.ok(Number(map.dataset.elevation)>=65)
  assert.equal(find('.hm-rail'),null)
  assert.equal(map.querySelectorAll('.hm-block').length,31)
  prepareMap(map)
  const position=node=>node.getAttribute('transform').slice(10,-1).split(' ').map(Number)
  function front(){
    return [...map.querySelectorAll('.hm-block')].sort((a,b)=>position(b)[1]-position(a)[1])[0]
  }
  const key=key=>act(async()=>map.dispatchEvent(Object.assign(
    new window.Event('keydown',{bubbles:true}),{key,shiftKey:true})))
  for(const sign of [1,-1]){
    const node=front(), [start]=position(node)
    await pointer(map,'pointerdown')
    await pointer(map,'pointermove',{clientX:160+sign*32})
    assert.ok((position(node)[0]-start)*sign>0,'front tile moves with the pointer')
    await pointer(map,'pointerup',{clientX:160+sign*32})
    assert.equal(selected(),'5')
    await click('[aria-label="复位视角"]')
    assert.equal(position(node)[0],start)
    await key(sign>0?'ArrowRight':'ArrowLeft')
    assert.ok((position(node)[0]-start)*sign>0,'keyboard matches pointer')
    await click('[aria-label="复位视角"]')
  }
  const node=front(),[start]=position(node)
  await pointer(map,'pointerdown')
  await pointer(map,'pointercancel')
  await pointer(map,'pointermove',{clientX:200})
  assert.equal(position(node)[0],start)
  await button('月历')
  await click('[data-date="2024-03-01"]')
  assert.equal(selected(),'0')
  assert.equal(find('.hm-grade .hm-bar').children.length,0)
  assert.equal(find('.hm-source .hm-bar').children.length,0)
  assert.ok(!find('.hm-details').textContent.includes('NaN'))
  await click('[data-date="2024-03-02"]')
  assert.equal(selected(),'5')
})

test('month and year hover preserve the text color paired with each heat level',()=>{
  const css=readFileSync(new URL('../src/learning-heatmap.css',import.meta.url),'utf8')
  assert.match(css,/\.lhm button:not\(:disabled,\.hm-day\):hover/)
  assert.match(css,/\.lhm button\.hm-day\{[^}]*color:var\(--label\)/)
  assert.doesNotMatch(css,/\.lhm button:not\(:disabled\):hover\s*\{[^}]*color:/)
})

test('heatmap numbers survive CSS optimizers that move font shorthands after numeric variants',()=>{
  const css=readFileSync(new URL('../src/learning-heatmap.css',import.meta.url),'utf8')
    .replace(/\/\*[\s\S]*?\*\//g,'').replace(/\s+/g,'')
  assert.match(css,/\.lhm,\.lhm\*\{[^}]*font-variant-numeric:tabular-nums/)
  assert.match(css,/font-family:-apple-system,BlinkMacSystemFont,"SFProText",Arial,/, 'prefer equal-width numerals before the Windows Segoe UI fallback')
  assert.doesNotMatch(css,/[{;]font:/,'font shorthand resets font-variant-numeric to normal')
})
