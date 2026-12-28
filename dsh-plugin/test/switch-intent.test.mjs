import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

for(const order of [['乙','丙'],['丙','乙']]){
  test('the last clicked course wins when reads return '+order.join(' then '),async t=>{
    const f=await fixture(t)
    const gates={乙:f.pause('乙'),丙:f.pause('丙')}
    await f.click('乙')
    await f.click('丙')
    for(const id of order)await act(async()=>gates[id].resolve())
    assert.equal(f.title(),'丙')
    assert.equal(f.view.id,'丙')
    assert.deepEqual(f.opened,['丙'])
    assert.equal(gates.乙.signal.aborted,true)
    assert.deepEqual(f.retained.map(h=>h.id),['甲','丙'])
  })
}

for(const stage of ['read','ready']){
  test('a failed final '+stage+' leaves the current course usable and an earlier success cannot take over',async t=>{
    const f=await fixture(t)
    const older=f.pause('乙'),latest=f.pause('丙',stage)
    await f.click('乙')
    await f.click('丙')
    await act(async()=>latest.reject(Error('连接失败')))
    await act(async()=>older.resolve())
    assert.equal(f.title(),'甲')
    assert.equal(f.view.id,'甲')
    assert.match(f.shadow.querySelector('[role=alert]').textContent,/连接失败/u)
    assert.deepEqual(f.opened,[])
    assert.deepEqual(f.retained.map(h=>h.releases),stage==='read'?[0]:[0,1])
    await f.click('丙')
    assert.equal(f.title(),'丙')
  })
}

test('a superseded hold is released immediately. A late rejection cannot replace the new course or display an error',async t=>{
  const f=await fixture(t)
  const older=f.pause('乙','ready')
  await f.click('乙')
  assert.equal(f.view.id,'甲')
  await f.click('丙')
  assert.deepEqual(f.retained.map(h=>h.releases),[1,1,0])
  await act(async()=>older.reject(Error('已忽略的失败')))
  assert.equal(f.title(),'丙')
  assert.equal(f.shadow.querySelector('[role=alert]')?.textContent,undefined)
  assert.deepEqual(f.opened,['丙'])
})

test('reselecting the current class, closing and reopening all cancel uncommitted navigation',async t=>{
  const f=await fixture(t)
  const read=f.pause('乙')
  await f.click('乙')
  await f.click('甲')
  assert.ok(read.signal.aborted)
  await act(async()=>read.resolve())
  const ready=f.pause('乙','ready')
  await f.click('乙')
  await act(async()=>f.view.discard())
  assert.deepEqual(f.retained.map(h=>h.releases),[1,1])
  const reopened=await f.open('丙')
  await act(async()=>ready.resolve())
  assert.equal(reopened.title(),'丙')
  assert.deepEqual(f.opened,[])
})

test('a changed binding or archived course cannot take over the displayed session',async t=>{
  const f=await fixture(t)
  const wrong=f.pause('乙','ready')
  await f.click('乙')
  await act(async()=>wrong.resolve('丙'))
  assert.equal(f.title(),'甲')
  const archived=f.pause('乙','ready')
  await f.click('乙')
  f.spaces.archivedSessionIds=['乙']
  await act(async()=>archived.resolve())
  assert.equal(f.title(),'甲')
  assert.deepEqual(f.opened,[])
  assert.deepEqual(f.retained.map(h=>h.releases),[0,1,1])
})

test('another window opening the target first prevents a duplicate commit or extra native navigation',async t=>{
  const f=await fixture(t)
  const ready=f.pause('乙','ready')
  await f.click('乙')
  const other=await f.open('乙')
  await act(async()=>ready.resolve())
  assert.equal(other.title(),'乙')
  assert.equal(f.title(),'甲')
  assert.deepEqual(f.opened,[])
  assert.deepEqual(f.retained.map(h=>h.releases),[0,1,0])
})

test('opening the new-class screen supersedes a pending recent course without navigating the native host',async t=>{
  const f=await fixture(t)
  const read=f.pause('乙')
  await f.click('乙')
  await act(async()=>f.shadow.querySelector('[aria-label="在工作区新建课程"]').click())
  await act(async()=>read.resolve())
  assert.ok(read.signal.aborted)
  assert.equal(f.shadow.querySelector('.library h2').textContent,'新建课程')
  assert.equal(f.view.id,'甲')
  assert.deepEqual(f.opened,[])
})

test('closing the native dialog aborts outstanding reads and isolates a newly opened window',async t=>{
  const f=await fixture(t)
  const read=f.pause('乙')
  await f.click('乙')
  await act(async()=>{
    const dialog=f.shadow.host.parentNode
    dialog.close()
    dialog.dispatchEvent(new window.Event('close'))
  })
  assert.ok(f.view.closed())
  assert.ok(read.signal.aborted)
  const next=await f.open('丙')
  await act(async()=>read.reject(Error('旧读取失败')))
  assert.equal(next.title(),'丙')
  assert.equal(next.shadow.querySelector('[role=alert]')?.textContent,undefined)
  assert.deepEqual(f.opened,[])
})
