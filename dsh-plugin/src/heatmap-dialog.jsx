import React,{useLayoutEffect,useRef} from 'react'
import {LearningHeatmap} from '../../components/dsh/learning-heatmap.jsx'
import chartStyles from './learning-heatmap.css'

export function HeatmapDialog({workspaces,current,call,close,theme}){
  const dialog=useRef(null)
  useLayoutEffect(()=>{
    const node=dialog.current
    node.showModal()
    return ()=>node.close()
  },[])
  return <dialog className="hm-window" aria-label="学习热力图" ref={dialog}
    onCancel={e=>{e.preventDefault();e.stopPropagation();close()}}
    onKeyDown={e=>e.stopPropagation()}>
    <style>{chartStyles}</style>
    <LearningHeatmap spaces={workspaces.map(ws=>({id:ws.workspaceId,key:ws.workspaceId+'\0'+ws.path,
      name:ws.title==='default-workspace'?'默认工作区':ws.title||ws.path,ws}))}
      current={current} read={(space,signal)=>call(space.ws,{action:'learning-heatmap'},signal)}
      theme={theme} close={close}/>
  </dialog>
}
