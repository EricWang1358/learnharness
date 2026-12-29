import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {act} from 'react'
import {createSync} from '../sync/host.mjs'
import {digest,withBook,workspaceKey} from '../sync/store.mjs'
import {draftCard} from '../src/draft.js'
import {messages,project} from '../src/lesson.js'
import {needsReview,reviewStatus} from '../src/sync.js'
import {filterRows,ledgerRows,originalCard,pendingReviewCount,practiceKey,practiceOption,reviewTarget} from '../src/retest.js'
import {fixture} from './studio-fixture.mjs'

const directory='DSHLearn/甲'
const start='/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题：""'
const learner=(seq,content)=>({type:'user/message',seq,time:100+seq,data:{source:{kind:'user'},content}})
const teacher=(seq,content)=>({type:'assistant/message',seq,time:100+seq,data:{message:{content}}})
const quiz='### 随堂题 · 单选\n下列哪个数是偶数？\nA. 三\nB. 四'
const events=(text=quiz)=>[learner(1,start),teacher(2,text),learner(3,'【作答 #2】\n选择：A. 三\n把握度：70%'),
  teacher(4,'### 批改 · 需复习\n检查能否被二整除。')]
const replay=events=>project(messages(events.map(event=>({event}))).rows)
const main={id:digest('main/topic'),grade:'incorrect',time:199,question:'选出所有偶数。',context:'在整数范围内',
  multiple:true,options:['一','二','四'],answer:'一',feedback:'逐项检查。'}

function library(t,journal=events()){
  const parent=fs.realpathSync.native(os.tmpdir()),home=fs.mkdtempSync(path.join(parent,'lh-practice-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),parent)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(home,'workspace'),base=path.join(home,'book')
  fs.mkdirSync(root)
  const ws={id:'ws',path:root,sessionIds:['甲']}
  const sessions=new Map([['甲',{header:{id:'甲',cwd:root},readEvents:async()=>journal}]])
  const host=()=>createSync({workspaceRegistry:{get:()=>ws,list:()=>[ws],archivedSessionIds:[]},
    get:key=>key==='sessions'?sessions:undefined},base)
  const client=host()
  const call=(payload,api=client)=>api.request({action:'view',directory,sessionId:'甲',workspaceId:'ws',...payload,workspacePath:root})
  const book=fn=>withBook(root,fn,base)
  const desktop=(attempts=[main])=>book(b=>b.publish({attempts,source:digest('desktop'),channel:'desktop',directory,
    title:'甲',updated:200,revision:1,rows:[],mastery:[]}))
  const overwrite=(id,question,value)=>{
    const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
    try{
      assert.equal(db.prepare('UPDATE review SET value=? WHERE course=? AND question=? AND time=?')
        .run(JSON.stringify(value),id,question,value.time).changes,1)
    }finally{db.close()}
  }
  return {journal,book,call,host,desktop,overwrite}
}

const save=(view,row,outcome,answer)=>({action:'retest-record',version:view.version,courseId:view.id,includeGradeCards:true,
  retest:{id:row.id,card:originalCard(row),expected:row.review?.time??null,outcome,answer}})

test('the ledger classifies each root once, retains variations in history and searches sources, dates and option text',()=>{
  const local=replay([...events(),learner(5,'【复测 #2】'),teacher(6,'### 复测题 · 简答\n3+4'),
    learner(7,'【作答 #6】\n思路：8'),teacher(8,'### 批改 · 需复习')])
  const key=digest('owner')
  const attempts=[{...main,channel:'desktop'}]
  const shared={originals:{2:key},reviews:{[key]:{outcome:'skipped',time:120}}}
  const rows=ledgerRows(local,attempts,shared)
  assert.equal(rows.length,3)
  assert.equal(rows.find(q=>q.native?.id===6).status,undefined)
  assert.equal(rows.find(q=>q.native?.id===2).status,'skipped')
  assert.equal(pendingReviewCount(local,attempts,shared),1)
  assert.equal(reviewStatus({grade:'skipped',review:{outcome:'assisted'}}),'pending')
  assert.equal(needsReview({...main,review:{outcome:'skipped'}}),false)
  const match=filterRows(rows,{query:'四 多选题',channel:'desktop',course:'甲',from:'1969-12-31',to:'1970-01-02'})
  assert.deepEqual(match.map(q=>q.id),[main.id])
  assert.deepEqual(filterRows(rows,{query:'',from:'2019-01-01'}),[])
  assert.notEqual(practiceKey(match[0]),practiceKey({...match[0],options:[...main.options].reverse()}))
  assert.equal(practiceOption('A、保留原序号',0),'A、保留原序号')
  assert.equal(practiceOption('未标号',1),'B. 未标号')
})

test('a failed variation targets its verified original and never a skipped, passed or ambiguous row',()=>{
  const local=replay([...events(),learner(5,'【复测 #2】'),teacher(6,'### 复测题 · 简答\n3+4'),
    learner(7,'【作答 #6】\n思路：8'),teacher(8,'### 批改 · 需复习')])
  const id=digest('local/latest')
  const shared={originals:{2:id},reviews:{}}
  assert.equal(reviewTarget(local,[],shared),'local/2')
  for(const outcome of ['independent','skipped']){
    assert.equal(reviewTarget(local,[],{...shared,reviews:{[id]:{outcome,time:200}}}),null)
  }
  const foreign={questions:[{id:2,status:'待复测',sharedRetry:main.id},{id:6,parent:2,status:'待复测'}]}
  assert.equal(reviewTarget(foreign,[main],shared),'synced/'+main.id)
  assert.equal(reviewTarget(foreign,[main],undefined),null)
  assert.equal(reviewTarget(foreign,[main,main],shared),null)
  assert.equal(reviewTarget(foreign,[{...main,review:{outcome:'skipped'}}],shared),null)
})

test('legacy inline choices use the explicit title, missing mode stays unknown, and inconsistent sources remain read-only',async t=>{
  const {desktop,call}=library(t)
  const literal='### 练习题 · 多选\n选出偶数。\nA. 三\nB. 四\nC. 六'
  const old={...main,question:literal,options:undefined,multiple:undefined}
  desktop([old])
  const view=await call({})
  const [shown]=ledgerRows({questions:[]},view.attempts,view)
  assert.equal(shown.question,'选出偶数。')
  assert.equal(shown.type,'多选题')
  assert.deepEqual(shown.options,['三','四','六'])
  assert.equal(shown.card.question,literal)
  await assert.rejects(call(save(view,shown,'independent','B. 四\nC. 六')))
  const saved=await call(save(view,old,'independent','B. 四\nC. 六'))
  assert.equal(saved.attempts[0].question,literal)
  assert.equal(saved.attempts[0].review.outcome,'independent')
  const project=q=>ledgerRows({questions:[]},[{...main,...q}],{})[0]
  assert.equal(project({multiple:undefined}).unknownMode,true)
  assert.equal(project({multiple:undefined}).type,'选择题')
  assert.ok(project({options:[{},'二']}).problemError)
  assert.ok(project({question:literal,multiple:false}).problemError)
  assert.ok(project({question:'题干\n参考答案：A'}).problemError)
})

test('a legacy topic is not part of the original exercise and cannot block a clean retry',async t=>{
  const {desktop,call}=library(t)
  desktop([{...main,topic:'词典解释\n答案：仅用造句'}])
  const view=await call({})
  const [shown]=ledgerRows({questions:[]},view.attempts,view)
  assert.ok(!shown.problemError)
  const saved=await call(save(view,shown,'independent','二、四'))
  assert.equal(saved.attempts[0].review.outcome,'independent')
  assert.equal(saved.attempts[0].question,main.question)
})

test('a native retry preserves the active classroom draft and original grade, rejects stale writes and replays the same receipt',async t=>{
  const {journal,call,host,book}=library(t,[...events(),teacher(5,'### 随堂题 · 简答\n下一题')])
  const local=replay(journal)
  const draft=command=>call({action:'answer-drafts',native:draftCard(local.pending),command})
  const first=(await draft({op:'list'})).own
  const value={picks:[],text:'独立的课堂草稿',thinking:'',confidence:70,dontKnow:false,followup:''}
  const saved=await draft({op:'save',id:first.id,base:null,value})
  const before=await call({})
  const [row]=ledgerRows(local,[],before).filter(q=>q.status==='pending')
  assert.ok(row.id)
  assert.deepEqual(Object.keys(before.originals),['2'])
  assert.doesNotMatch(JSON.stringify(before),/独立的课堂草稿/u)
  const initial=save(before,row,'assisted','B. 四')
  const original=book(b=>b.view(before.id)).attempts[0]
  for(const override of [
    {id:digest('foreign')},{expected:100},{card:{...initial.retest.card,question:'同题号的新题'}},
    {card:{...initial.retest.card,multiple:true}},{card:{...initial.retest.card,options:['四','三']}},
    {outcome:'correct'},{outcome:'skipped'},{answer:''},{answer:'长'.repeat(32001)},
  ])await assert.rejects(call({...initial,retest:{...initial.retest,...override}}))
  await assert.rejects(call({...initial,courseId:digest('another')}))
  await assert.rejects(call({...initial,version:digest('old')}))
  const assisted=await call(initial)
  assert.deepEqual(assisted.passed,[])
  assert.equal(assisted.reviews[row.id].outcome,'assisted')
  const repeated=await call(initial,host())
  assert.equal(repeated.version,assisted.version)
  assert.deepEqual(repeated.reviews,assisted.reviews)
  await assert.rejects(call(save(before,row,'independent','B. 四')))
  const completed=await call(save(assisted,{...row,review:assisted.reviews[row.id]},'independent','B. 四'))
  assert.deepEqual(completed.passed,[2])
  assert.equal(completed.reviews[row.id].answer,'B. 四')
  assert.equal(pendingReviewCount(local,[],completed),0)
  await assert.rejects(call(save(completed,{...row,review:completed.reviews[row.id]},'incorrect','A. 三')))
  assert.deepEqual((await draft({op:'list'})).own,saved.row)
  const {review,...preserved}=book(b=>b.view(before.id)).attempts[0]
  assert.deepEqual(preserved,original)
  assert.equal(review.outcome,'independent')
  assert.deepEqual((await call({},host())).passed,[2])
})

test('a Main miss can be skipped and tried again, preserving Main context, and duplicate source IDs cannot be scored',async t=>{
  const {desktop,call,book}=library(t)
  desktop()
  const view=await call({})
  const [q]=view.attempts
  assert.equal(q.channel,'desktop')
  await assert.rejects(call(save(view,{...q,context:'另一段上下文'},'skipped')))
  const skipped=await call(save(view,q,'skipped'))
  assert.equal(needsReview(skipped.attempts[0]),false)
  const failed=await call(save(skipped,skipped.attempts[0],'incorrect','A. 一'))
  assert.equal(needsReview(failed.attempts[0]),true)
  const pass=await call(save(failed,failed.attempts[0],'independent','B. 二\nC. 四'))
  assert.deepEqual(pass.passed,[])
  assert.equal(pass.attempts[0].review.outcome,'independent')
  assert.equal(pass.attempts[0].grade,'incorrect')
  book(b=>b.publish({attempts:[main],source:digest('duplicate'),channel:'desktop',directory,
    title:'甲',updated:210,revision:1,rows:[],mastery:[]}))
  const ambiguous=await call({})
  await assert.rejects(call(save(ambiguous,ambiguous.attempts[0],'independent','B. 二\nC. 四')))
  assert.ok(ledgerRows({questions:[]},ambiguous.attempts,ambiguous).every(q=>q.ambiguous))
})

async function studio(t,{text=quiz,desktop=false}={}){
  const env=library(t,events(text))
  if(desktop)env.desktop(Array.isArray(desktop)?desktop:undefined)
  const calls=[]
  let poll
  const timers={
    setInterval(fn,ms){if(ms===9000)poll=fn;return fn},
    clearInterval(fn){if(poll===fn)poll=undefined},
  }
  const app=await fixture(t,{timers,connection:{isLoopback:true,rpc:{async call(api,method,payload){
    if(payload.action==='list')return {ok:true,value:[]}
    if(payload.action==='retest-record')calls.push(payload)
    return {ok:true,value:await env.call(payload)}
  }}}})
  await act(async()=>app.bindings.get('甲').eventSource.publish({entries:env.journal.map(event=>({event}))}))
  const find=selector=>app.shadow.querySelector(selector)
  const click=selector=>act(async()=>{
    const el=find(selector)
    assert.ok(el&&!el.disabled,selector)
    el.click()
  })
  const press=title=>act(async()=>{
    const el=[...app.shadow.querySelectorAll('button')].find(b=>b.textContent===title)
    assert.ok(el&&!el.disabled,title)
    el.click()
  })
  const pick=i=>act(async()=>{
    const el=find('[data-retest-option="'+i+'"]')
    assert.ok(el&&!el.disabled,'offer choice '+i)
    el.checked=true
    el.click()
  })
  await click('button[aria-label="错题复测"]')
  return {...app,...env,find,click,press,pick,calls,refresh:()=>act(async()=>poll())}
}

test('skipping the last miss retires its classroom shortcut without hiding the skipped exercise',async t=>{
  const {find,click,press,pick,call}=await studio(t)
  await press('跳过本题')
  assert.equal(find('[data-retest-status=pending]').textContent.trim(),'待复测 0')
  assert.equal(find('[data-retest-status=skipped]').textContent.trim(),'已跳过 1')
  await press('回到课堂')
  assert.doesNotMatch(find('.shortcuts').textContent,/去复测/u)
  await click('button[aria-label="错题复测"]')
  await click('[data-retest-status=skipped]')
  await pick(1)
  await click('[data-testid=retest-check]')
  await click('[data-testid=retest-assess-pass]')
  assert.deepEqual((await call({})).passed,[2])
  await press('回到课堂')
  assert.doesNotMatch(find('.shortcuts').textContent,/去复测/u)
  assert.match(find('.record').textContent,/复测通过/u)
})

test('the classroom shortcut lands on the latest local miss even past a page of newer Main misses',async t=>{
  const desktop=Array.from({length:18},(_,i)=>({...main,id:digest('newer/'+i),time:main.time+i}))
  const {find,press,click}=await studio(t,{desktop})
  assert.match(find('.practice-card').textContent,/Main/u)
  await press('回到课堂')
  assert.match(find('.record').textContent,/下列哪个数是偶数/u)
  await press('去复测')
  assert.match(find('.practice-card').textContent,/下列哪个数是偶数/u)
  assert.match(find('.practice-list [aria-pressed=true]').textContent,/下列哪个数是偶数/u)
  assert.match(find('.practice').textContent,/2 \/ 2/u)
  await press('回到课堂')
  await click('button[aria-label="错题复测"]')
  assert.match(find('.practice-card').textContent,/Main/u)
})

test('a remote correction before the first interaction never turns an independent answer into an assisted one',async t=>{
  const {find,click,pick,call,book,refresh}=await studio(t)
  const view=await call({}),id=view.originals[2]
  const prior={time:500,outcome:'incorrect',answer:'另一端的作答'}
  book(b=>b.review(view.id,id,prior,null))
  await refresh()
  assert.doesNotMatch(find('.practice-card').textContent,/另一端已更新|另一端的作答/u)
  await pick(1)
  await click('[data-testid=retest-check]')
  assert.match(find('.practice-card').textContent,/另一端的作答/u)
  await click('[data-testid=retest-assess-pass]')
  const saved=(await call({})).reviews[id]
  assert.equal(saved.outcome,'independent')
  assert.equal(saved.answer,'B. 四')
})

test('seeing options alone pins the original review even before any answer is entered',async t=>{
  const {find,click,press,call,book,refresh}=await studio(t,{text:'### 随堂题 · 单选\n2+2？\nA. 三\nB. 四'})
  const view=await call({}),id=view.originals[2]
  await click('[data-testid=retest-reveal]')
  book(b=>b.review(view.id,id,{time:500,outcome:'incorrect',answer:'另一端的作答'},null))
  await refresh()
  assert.match(find('.practice-card').textContent,/另一端已更新/u)
  assert.ok(find('[data-retest-option]').disabled)
  await press('确认新记录，保留作答继续')
  assert.ok(!find('[data-retest-option]').disabled)
})

for(const [field,patch,desktop] of [['answer',{answer:'另一端原位订正'},false],['outcome',{outcome:'assisted'},true]]){
  test('a legacy writer changing the '+field+' without advancing time locks an open assessment',async t=>{
    const {find,refresh,click,press,pick,calls,call,book,overwrite}=await studio(t,{desktop})
    const view=await call({})
    const id=desktop?main.id:view.originals[2]
    const prior={time:500,outcome:'incorrect',answer:'上次作答'}
    book(b=>b.review(view.id,id,prior,null))
    await refresh()
    await click('[data-retest-status=skipped]')
    await click('[data-retest-status=pending]')
    await pick(1)
    await click('[data-testid=retest-check]')
    assert.match(find('.practice-comparison').textContent,/上次作答/u)
    const corrected={...prior,...patch}
    overwrite(view.id,id,corrected)
    await refresh()
    assert.match(find('.practice').textContent,/另一端已更新/u)
    const pass=find('[data-testid=retest-assess-pass]')
    assert.ok(pass.disabled)
    await act(async()=>pass.click())
    assert.equal(calls.length,0)
    assert.deepEqual((await call({})).reviews[id],corrected)
    await press('确认新记录，保留作答继续')
    assert.equal(find('[data-retest-option="1"]').checked,true)
    await click('[data-testid=retest-check]')
    await click('[data-testid=retest-assess-pass]')
    assert.equal(calls.length,1)
    assert.equal(calls[0].retest.expected,500)
    assert.equal(calls[0].retest.outcome,'assisted')
    assert.equal((await call({})).reviews[id].outcome,'assisted')
    assert.doesNotMatch(find('.practice').textContent,/另一端已更新/u)
  })
}

test('shipped ledger keeps single-choice work across filters, hides answers before comparison and records once on double click',async t=>{
  const {find,click,pick,calls,prompts,call}=await studio(t)
  const check='[data-testid=retest-check]'
  assert.ok(find(check).disabled)
  await pick(1)
  await click('[data-retest-status="passed"]')
  await click('[data-retest-status="pending"]')
  assert.equal(find('[data-retest-option="1"]').checked,true)
  assert.doesNotMatch(find('.practice').textContent,/检查能否被二整除/u)
  await click(check)
  assert.match(find('.practice').textContent,/检查能否被二整除/u)
  assert.equal(calls.length,0)
  const pass=find('[data-testid=retest-assess-pass]')
  await act(async()=>{pass.click();pass.click()})
  assert.equal(calls.length,1)
  assert.equal(calls[0].retest.answer,'B. 四')
  assert.deepEqual((await call({})).passed,[2])
  assert.equal(prompts.length,0)
  assert.match(find('.practice-card').textContent,/复测通过/u)
  await click('[data-retest-status=passed]')
  assert.match(find('.practice-card').textContent,/B\. 四/u)
})

test('shipped Main multi-choice retry uses original order and leaves the local card pending',async t=>{
  const {find,click,pick,calls,call}=await studio(t,{desktop:true})
  assert.match(find('.practice-card').textContent,/Main.*在整数范围内/u)
  await pick(2)
  await pick(1)
  await click('[data-testid=retest-check]')
  await click('[data-testid=retest-assess-pass]')
  assert.equal(calls[0].retest.answer,'B. 二\nC. 四')
  assert.deepEqual((await call({})).passed,[])
  await click('[data-retest-status=pending]')
  assert.match(find('.practice-card').textContent,/DSH.*本次课堂/u)
})

test('shipped retry revealing a standalone question counts as assisted and an independent answer can follow',async t=>{
  const {find,click,press,pick,calls,call}=await studio(t,{text:'### 随堂题 · 单选\n2+2？\nA. 三\nB. 四'})
  assert.equal(find('[data-retest-option]'),null)
  await click('[data-testid=retest-reveal]')
  await pick(1)
  await click('[data-testid=retest-check]')
  await click('[data-testid=retest-assess-pass]')
  assert.equal(calls[0].retest.outcome,'assisted')
  await press('独立重做')
  assert.equal(find('[data-retest-option]'),null)
  const field=find('[data-testid=retest-answer]')
  await act(async()=>{field.value='四';field.dispatchEvent(new window.Event('input',{bubbles:true}))})
  await click('[data-testid=retest-check]')
  await click('[data-testid=retest-assess-pass]')
  assert.equal(calls[1].retest.outcome,'independent')
  assert.deepEqual((await call({})).passed,[2])
})

test('free-response self-assessment survives another window updating the review and never overwrites its result silently',async t=>{
  const {find,click,press,call,book}=await studio(t,{text:'### 随堂题 · 简答\n解释什么是奇数。'})
  const original=await call({})
  const id=original.originals[2]
  const field=find('[data-testid=retest-answer]')
  await act(async()=>{field.value='不能被二整除的整数。';field.dispatchEvent(new window.Event('input',{bubbles:true}))})
  await click('[data-testid=retest-check]')
  book(b=>b.review(original.id,id,{time:500,outcome:'incorrect',answer:'另一端的作答'},null))
  await click('[data-testid=retest-assess-pass]')
  assert.equal((await call({})).reviews[id].answer,'另一端的作答')
  assert.match(find('.practice').textContent,/尚未确认/u)
  await press('重新读取')
  assert.match(find('.practice').textContent,/另一端已更新/u)
  assert.match(find('.practice').textContent,/不能被二整除的整数。/u)
  assert.ok(find('[data-testid=retest-assess-pass]').disabled)
  await press('确认新记录，保留作答继续')
  await click('[data-testid=retest-check]')
  assert.match(find('.practice-comparison').textContent,/不能被二整除的整数。/u)
  assert.equal((await call({})).reviews[id].answer,'另一端的作答')
})
