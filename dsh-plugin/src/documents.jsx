import React, {useEffect, useState} from 'react'
import {ChevronLeft, ChevronRight, RotateCcw} from 'lucide-react'
import {courseFiles, notesFile, progressFile, readCourseFile} from './course-files.js'
import {stillOwned} from './session.js'
import {Prose} from './prose.jsx'

export function Documents({ctx, workspace, sessionId, meta, owned, children}) {
  const [file, setFile]=useState('')
  const [pages,setPages]=useState([1])
  const [generation, refresh]=useState(0)
  const [result, show]=useState()
  const offset=pages.at(-1)
  const key=JSON.stringify([file,offset,generation])
  useEffect(()=>{
    if(!file||!owned) return
    const controller=new AbortController()
    readCourseFile(courseFiles(ctx,workspace.path),sessionId,workspace,meta,file,offset,controller.signal,
      ()=>stillOwned(ctx,workspace,sessionId)).then(page=>{
      if(!controller.signal.aborted) show({key,...page})
    }).catch(error=>{
      if(!controller.signal.aborted)show({key,error:error.message||'请在 DSH 检查文件权限。'})
    })
    return ()=>controller.abort()
  },[key,owned,sessionId])
  const current=result?.key===key?result:null
  const open=name=>{setFile(name);setPages([1]);refresh(n=>n+1)}
  return <>
    <div className="folder-tabs" role="group" aria-label="笔记来源">
      {[['','本次会话'],[notesFile,'笔记原件'],[progressFile,'学习进度']].map(([id,name])=>
        <button key={id} aria-pressed={file===id} onClick={()=>open(id)}>{name}</button>)}
    </div>
    {!file?children:<>
      <div className="bar">
        <p className="hint">{meta.directory+'/'+file}</p>
        <button aria-label="刷新文件" title="刷新文件" onClick={()=>open(file)}><RotateCcw/></button>
      </div>
      {!owned?<p role="alert">请检查当前工作区和 DSH 连接。</p>:
        !current?<p role="status">正在读取课程文件…</p>:
        current.error?<p role="alert">{current.error}</p>:<>
          <article><Prose text={current.text||'文件里还没有内容。'}/></article>
          {(pages.length>1||current.next)&&<div className="actions">
            <button disabled={pages.length===1} onClick={()=>setPages(p=>p.slice(0,-1))}><ChevronLeft/>上一页</button>
            <span>第 {pages.length} 页</span>
            <button disabled={!current.next} onClick={()=>setPages(p=>[...p,current.next])}>下一页<ChevronRight/></button>
          </div>}
        </>}
    </>}
  </>
}
