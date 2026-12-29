import assert from 'node:assert/strict'
import test from 'node:test'
import {desktopHistory} from '../sync/answer-history.mjs'

const key=i=>i.toString(16).padStart(64,'0')
const attempt=(i,extra={})=>({
  id:key(i),channel:'desktop',time:i,topic:'乘法',question:'题目'+i,context:'解题材料'+i,
  grade:'correct',answer:'作答'+i,confidence:70,feedback:'讲解'+i,...extra,
})
const encoded=data=>JSON.stringify(data).replaceAll('<','\\u003c').replaceAll('>','\\u003e')

test('no Main record gives the regular DSH lesson its unchanged path',()=>{
  assert.equal(desktopHistory(undefined),undefined)
  assert.equal(desktopHistory([]),undefined)
  assert.equal(desktopHistory([null,attempt(1,{channel:'plugin'}),{channel:'notes'},{}]),undefined)
})

test('one committed answer contributes one excerpt with the actual choice labels and original grade',()=>{
  const source=attempt(1,{
    question:'哪些是偶数？',context:'按整数的奇偶性判断。',grade:'incorrect',
    options:['二','七','四','未选内容'],multiple:true,answer:'二、七\n思路：只看个位',
    confidence:0,feedback:'七是奇数。',review:{time:5,outcome:'independent',answer:'复测作答'},
    correctAnswer:'答案键',draft:'未提交草稿',thinking:'助手内部内容',
  })
  const rows=[source,structuredClone(source),attempt(2,{channel:'plugin'}),attempt(3,{channel:'notes'})]
  const before=structuredClone(rows)
  const {summary,ids}=desktopHistory(rows)
  assert.deepEqual(rows,before)
  assert.deepEqual(ids,new Set([source.id]))
  assert.equal(summary.统计.已作答,1)
  assert.equal(summary.统计.错误,1)
  assert.equal(summary.统计.正确,0)
  assert.equal(summary.摘录条数,1)
  assert.deepEqual(summary.已交卷摘录,[{
    知识点:'乘法',题干:source.question,背景:source.context,题型:'多选',作答:source.answer,
    把握度:0,判分:'错误',批改:source.feedback,复测结果:'独立通过',
  }])
  assert.doesNotMatch(encoded(summary),/答案键|草稿|未选内容|复测作答|助手内部内容|题目2|题目3|[a-f0-9]{64}/u)
})

test('all native grades remain distinct, skips counted once and missing answers never reconstructed',()=>{
  const grades=['correct','incorrect','unknown','weak','assisted','ungraded','skipped']
  const rows=grades.map((grade,i)=>attempt(i,{grade}))
  rows[0].id='12345678-1234-1234-1234-123456789abc'
  rows[0].options=['甲','乙']
  rows[0].multiple=false
  rows[1].options=['甲','乙']
  rows[1].confidence=105
  rows[2].review={time:-5,outcome:'independent'}
  rows[5].answer=undefined
  rows.push(structuredClone(rows[6]))
  const {summary,ids}=desktopHistory(rows)
  assert.deepEqual(ids,new Set(rows.map(q=>q.id)))
  assert.deepEqual(summary.统计,{已作答:6,正确:1,错误:1,我还不会:1,待巩固:1,提示后完成:1,未判分:1,跳过:1})
  assert.equal(summary.摘录条数,5)
  assert.deepEqual(summary.已交卷摘录.map(q=>q.题干),['题目4','题目3','题目2','题目1','题目0'])
  const find=i=>summary.已交卷摘录.find(q=>q.题干==='题目'+i)
  assert.equal(find(0).题型,'单选')
  assert.equal(find(1).题型,'选择题')
  assert.equal(find(1).把握度,undefined)
  assert.equal(find(2).复测结果,undefined)
  assert.doesNotMatch(encoded(summary),/题目[56]|解题材料[56]|作答6|讲解[56]/u)
  const ungraded=desktopHistory([attempt(8,{grade:'ungraded',feedback:undefined})]).summary
  assert.equal(ungraded.已交卷摘录[0].判分,'未判分')
  assert.equal(ungraded.已交卷摘录[0].批改,undefined)
})

test('conflicting IDs, damaged envelopes and unknown provenance neither guess grades nor emit text',()=>{
  for(const change of [
    {channel:'plugin'},{channel:undefined},{answer:'另一份作答'},{grade:'incorrect'},
    {question:'另一道题'},{context:'不同的背景'},{options:['丙','丁']},{multiple:true},{time:9},
  ]){
    const first=attempt(4,{options:['甲','乙']})
    const other={...first,...change}
    for(const rows of [[first,other],[other,first]]){
      const {summary,ids}=desktopHistory(rows)
      assert.deepEqual(ids,new Set([first.id]))
      assert.equal(summary.统计.已作答,0)
      assert.equal(summary.统计.未核对,1)
      assert.deepEqual(summary.已交卷摘录,[])
    }
  }
  const broken=[{id:'bad'},{time:-1},{time:Infinity},{grade:'constructor'},{question:null}]
  const rows=broken.map((fields,i)=>attempt(i,fields))
  const {summary,ids}=desktopHistory([...rows,attempt(10)])
  assert.ok(rows.every(q=>ids.has(q.id)))
  assert.equal(summary.统计.已作答,1)
  assert.equal(summary.统计.未核对,broken.length)
  assert.equal(summary.摘录条数,1)
  assert.equal(summary.已交卷摘录[0].作答,'作答10')
})

test('the escaped Main digest has a fixed limit independent of total attempts or Unicode expansion',()=>{
  const long='<题目>\u0001𝟘😃'.repeat(200)
  const attempts=Array.from({length:1000},(_,i)=>attempt(i,{
    grade:i===1?'incorrect':'correct',question:'第'+i+'题'+long,
    context:long,topic:long,answer:long,feedback:long,
  }))
  const {summary,ids}=desktopHistory(attempts)
  assert.equal(ids.size,1000)
  assert.equal(summary.统计.已作答,1000)
  assert.equal(summary.统计.错误,1)
  assert.ok(summary.摘录条数>1&&summary.摘录条数<1000)
  assert.equal(summary.已交卷摘录.length,summary.摘录条数)
  assert.ok(summary.已交卷摘录.some(q=>q.题干.startsWith('第999题')))
  assert.ok(summary.已交卷摘录.some(q=>q.判分==='错误'))
  assert.ok(encoded(summary).length<=4096)
  assert.ok(JSON.stringify(summary).isWellFormed())
  assert.doesNotMatch(encoded(summary),/\\u[dD][89abAB][0-9a-fA-F]{2}…/u)
  assert.equal(encoded(desktopHistory(attempts).summary),encoded(summary))
})
