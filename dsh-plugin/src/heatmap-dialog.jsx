import React,{useLayoutEffect,useRef} from 'react'
import {LearningHeatmap} from '../../components/dsh/learning-heatmap.jsx'
import {distinguishingPathSuffixes,workspaceTitle} from './course-picker.js'
import chartStyles from './learning-heatmap.css'

export function HeatmapDialog({workspaces,current,call,close,theme}){
  const dialog=useRef(null)
  const suffixes=distinguishingPathSuffixes(workspaces)
  const spaces=workspaces.map(ws=>{
    const suffix=suffixes.get(ws.workspaceId)
    const name=workspaceTitle(ws)
    return {id:ws.workspaceId,key:ws.workspaceId+'\0'+ws.path,ws,
      name:name==='全部工作区'?ws.path:name+(suffix?' · '+suffix:'')}
  })
  useLayoutEffect(()=>{
    const node=dialog.current
    node.showModal()
    return ()=>node.close()
  },[])
  return <dialog className="hm-window" aria-label="学习热力图" ref={dialog}
    onCancel={e=>{e.preventDefault();e.stopPropagation();close()}}
    onKeyDown={e=>e.stopPropagation()}>
    <style>{chartStyles}</style>
    <LearningHeatmap spaces={spaces} current={current} read={(space,signal)=>space?
      call(space.ws,{action:'learning-heatmap'},signal):call(null,{action:'learning-heatmap-all'},signal)}
      theme={theme} close={close}/>
  </dialog>
}
