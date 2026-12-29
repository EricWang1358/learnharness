import test from 'node:test'
import assert from 'node:assert/strict'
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

test('the shipped classroom keeps the same session and date through sources, hours and all three views',async t=>{
  const {app,find,click,button,total,selected}=await setup(t,()=>data)
  await click('[data-testid="dsh-heatmap"]')
  assert.equal(find('.hm-window').open,true)
  assert.equal(find('.hm-map').querySelectorAll('[data-day]').length,31)
  assert.equal(total(),'5')
  await click('.hm-hours button:nth-child(11)')
  assert.equal(find('.hm-source b').textContent,'0')
  assert.equal(find('.hm-source div:last-child b').textContent,'3')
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
