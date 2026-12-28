import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {createSync} from '../sync/host.mjs'
import {digest,withBook} from '../sync/store.mjs'

const legacy=value=>crypto.createHash('sha256').update(value).digest('hex')
const source=legacy('plugin/s')
const question=source+'/q/1'

test('Whole strings and notebook byte ranges retain their existing v1 digests',()=>{
  const bytes=Buffer.from([0xff,0xef,0xbb,0xbf,0,0x7f,0x80,0x21])
  for(const value of ['',question,'目录/数学 🧠\r\n\0\uD800',bytes,bytes.subarray(1,7),'多字节'.repeat(100000)])
    assert.equal(digest(value),legacy(value))
})

test('An empty review table needs no second question lookup; later desktop reviews remain visible',async t=>{
  const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lh-cold-')))
  t.after(()=>fs.rmSync(tmp,{force:true,recursive:true,maxRetries:3}))
  const base=path.join(tmp,'book'),root=path.join(tmp,'work')
  fs.mkdirSync(root)
  const directory='DSHLearn/数学'
  const txt=['/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："数列"',
    '### 随堂题 · 简答\n1+1？','【作答 #1】\n思路：3','### 批改 · 错误\n请重试']
  const events=txt.map((text,seq)=>({seq,time:100+seq,type:seq%2?'assistant/message':'user/message',
    data:seq%2?{message:{content:text}}:{source:{kind:'user'},content:text}}))
  const ws={id:'ws',path:root,sessionIds:['s']}
  const live={header:{id:'s',cwd:root},readEvents:async()=>events}
  const services={sessions:new Map([['s',live]])}
  const host=()=>createSync({workspaceRegistry:{list:()=>[ws],get:()=>ws,archivedSessionIds:[]},get:k=>services[k]},base)
  const api=host()
  const view=(version,client=api)=>client.request({action:'view',workspaceId:'ws',workspacePath:root,
    sessionId:'s',directory,version})
  const key=legacy(question)
  const read=fn=>withBook(root,fn,base)
  const whole=t.mock.method(crypto,'hash')
  const chunks=t.mock.method(crypto.Hash.prototype,'update')
  const count=()=>whole.mock.calls.filter(({arguments:args})=>args[1]===question).length+
    chunks.mock.calls.filter(({arguments:args})=>args[0]===question).length
  const first=await view()
  assert.deepEqual(first.passed,[])
  assert.equal(read(book=>book.view(first.id).attempts[0].id),key)
  assert.equal(count(),1)
  assert.deepEqual(await view(first.version),{unchanged:true})
  assert.equal(count(),1)
  read(book=>book.review(first.id,key,{time:201,outcome:'assisted'},null))
  const helped=await view(first.version)
  assert.deepEqual(helped.passed,[])
  read(book=>book.review(first.id,key,{time:202,outcome:'independent'},201))
  const passed=await view(helped.version)
  assert.deepEqual(passed.passed,[1])
  assert.deepEqual(await view(undefined,host()),passed)
})
