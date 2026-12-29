import assert from 'node:assert/strict'
import test from 'node:test'
import {startClass} from '../src/session.js'

const text='/learnharness 开课\n课程名："几何"\n课程目录："DSHLearn/几何"\n本次主题："相似三角形"'
const description='学习课堂'
const store=value=>({getSnapshot:()=>value})

for(const state of ['blank','not yet listed','archived','moved','child','parent summary','removed',
  'delisted while opening','moved during acknowledgement','archived while showing']){
  test('new session ownership during startup: '+state,async()=>{
    const workspace={workspaceId:'ws',path:'C:/Study',sessionIds:[]}
    const other={workspaceId:'other',path:'C:/Other',sessionIds:[]}
    const spaces={phase:'ready',state:'idle',items:[workspace,other],archivedSessionIds:[]}
    const native={openState:'open',pendingSubmissions:[]}
    const byId={}
    const calls=[]
    let child
    const binding={
      eventSource:store({entries:[],hasMore:false}),
      session:{
        getSnapshot:()=>native,
        async prompt(content){
          calls.push(['prompt',content[0].text])
          if(state==='moved during acknowledgement'){workspace.sessionIds=[];other.sessionIds.push('new')}
          return {ok:true,value:{accepted:true}}
        },
        async rename(){calls.push('rename')},
      },
    }
    const ctx={
      workspaces:{list:store(spaces)},
      sessions:{
        list:store({byId}),
        async create({workspaceId}){
          assert.equal(workspaceId,'ws')
          if(state!=='not yet listed'){
            byId.new={id:'new',blank:true}
            workspace.sessionIds.push('new')
          }
          return 'new'
        },
        subagentAddress:()=>child,
        async using(id,options,run){
          assert.equal(id,'new')
          if(state==='delisted while opening')workspace.sessionIds=[]
          return run({binding})
        },
      },
      modelDirectories:{directoryFor:()=>({store:store({routable:true})})},
      remote:{skills:{async list(){
        if(state==='archived')spaces.archivedSessionIds.push('new')
        if(state==='moved'){workspace.sessionIds=[];other.sessionIds.push('new')}
        if(state==='child')child='nested'
        if(state==='parent summary')byId.new.parentId='parent'
        if(state==='removed')native.removed=true
        return {ok:true,value:{skills:[{name:'learnharness',modelInvocable:true,description}]}}
      }}},
    }
    const windows={reserve:()=>({closed:()=>false,discard(){},show(info){
      calls.push(['show',info.sessionId])
      if(state==='archived while showing')spaces.archivedSessionIds.push('new')
    }})}
    const start=startClass(ctx,windows,workspace,text,new AbortController().signal,id=>calls.push(['open',id]),
      {description,synced:state==='archived while showing',checkWorkspace(){assert.equal(spaces.items[0].path,'C:/Study')}})
    if(state==='blank'||state==='not yet listed'){
      await start
      assert.deepEqual(calls,[['prompt',text],'rename',['show','new'],['open','new']])
    }else if(state==='moved during acknowledgement'){
      await assert.rejects(start,/已接收.*避免重复发送/)
      assert.deepEqual(calls,[['prompt',text]])
    }else if(state==='archived while showing'){
      await assert.rejects(start,/会话/)
      assert.deepEqual(calls,[['show','new']])
    }else{
      await assert.rejects(start,/会话/)
      assert.deepEqual(calls,[])
    }
  })
}
