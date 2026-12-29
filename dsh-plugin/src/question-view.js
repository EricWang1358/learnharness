import {useLayoutEffect, useRef, useState} from 'react'
import {measureQuestionLayout, onFontsLoaded, questionCardGeometry, solveMeasured} from '../../components/question-layout.ts'
import {captureReadingPosition, restoreReadingPosition, scrollNearest} from '../../components/dock-switch.ts'

// Match the desktop dock's scroll thresholds. In DSH the journal actually
// grows when the question folds. Its resulting scrollTop clamp is not an
// instruction to reopen the question (or to move the learner to the end).
const collapseDistance=96,expandDistance=16

export function useQuestionHistory(dock,journal,locked) {
  const [folded,setFolded]=useState(false)
  const manual=useRef(false)
  const collapsed=folded&&!locked
  useLayoutEffect(()=>{
    if(locked){manual.current=false;setFolded(false);return}
    const panel=journal?.current
    if(!panel)return
    if(manual.current&&collapsed)dock.current.querySelector('.question-strip').focus({preventScroll:true})
    if(manual.current&&!collapsed) {
      panel.scrollTop=panel.scrollHeight
      const picked=dock.current.querySelector('[data-kbdrow][aria-checked=true], [data-kbdrow][aria-pressed=true]')
      const field=dock.current.querySelector('textarea')
      const first=dock.current.querySelector('[data-kbdrow="0"][role]')
      const target=field.value?field:picked??first??field
      target.focus({preventScroll:true})
      target.scrollIntoView?.({block:'nearest'})
    }
    manual.current=false
    let top=panel.scrollTop,height=panel.clientHeight,content=panel.scrollHeight
    function scroll() {
      const delta=panel.scrollTop-top
      const resized=height!==panel.clientHeight||content!==panel.scrollHeight
      top=panel.scrollTop
      height=panel.clientHeight
      content=panel.scrollHeight
      if(resized)return
      const distance=content-height-top
      if(!collapsed&&delta<0&&distance>collapseDistance)setFolded(true)
      else if(collapsed&&delta>0&&distance<expandDistance)setFolded(false)
    }
    // When the journal has grown all the way to the end, another wheel
    // gesture cannot produce a scroll event. A downward gesture still
    // means return to the card. Ignore zoom and nested reading surfaces.
    function bottomWheel(e) {
      if(e.ctrlKey||e.metaKey||e.deltaY<=0||e.target.closest?.('pre,.table-scroll,.equation'))return
      if(panel.scrollHeight-panel.clientHeight-panel.scrollTop<expandDistance)setFolded(false)
    }
    panel.addEventListener('scroll',scroll,{passive:true})
    if(collapsed)panel.addEventListener('wheel',bottomWheel,{passive:true})
    return ()=>{
      panel.removeEventListener('scroll',scroll)
      panel.removeEventListener('wheel',bottomWheel)
    }
  },[dock,journal,collapsed,locked])
  function setManual(value){manual.current=true;setFolded(value)}
  return {collapsed,fold:()=>setManual(true),expand:()=>setManual(false)}
}

// DSH renders the same question inside a shadow root, without Tailwind or
// Main's appearance provider. Feed the shared solver its real rendered
// blocks. Re-use the measured curves on sidebar, thread and window resizes.
export function useQuestionColumns(dock,hasOptions,collapsed) {
  const [layout,setLayout]=useState(null)
  const reading=useRef(null)
  const measurement=useRef(null)
  useLayoutEffect(()=>{
    const root=dock.current,desk=root.closest('.desk'),shell=root.parentElement
    const Observer=root.ownerDocument.defaultView?.ResizeObserver
    if(!desk||!Observer)return
    const {base,floor,chrome}=questionCardGeometry()
    const parts={root,question:root.querySelector('.question-face'),
      options:hasOptions?root.querySelector('.choices'):null,confidence:root.querySelector('.rail')}
    let lastWidth
    function apply() {
      const available=desk.clientWidth-chrome
      if(collapsed||available<=0||available===lastWidth)return
      lastWidth=available
      const request={base,floor,available}
      // The card key changes with its stem, mode and options. A fold, a
      // keystroke or a sidebar resize does not invalidate its measurements.
      let next
      if(measurement.current)next=solveMeasured(measurement.current,request)
      else {
        const result=measureQuestionLayout(parts,request)
        measurement.current=result.measure
        next=result.layout
      }
      const columns=next.kind==='columns'
      if(columns!==parts.question.hasAttribute('data-dock-scroll-area')) {
        const active=root.getRootNode().activeElement
        reading.current={
          anchors:captureReadingPosition(parts.question.querySelector('.prose'),parts.options,columns),
          focus:parts.options?.contains(active)||parts.confidence.contains(active)?active:null,
        }
      }
      shell.style.setProperty('--lh-question-width',(next.width+2)+'px')
      setLayout(columns?next.question:null)
    }
    apply()
    const observer=collapsed?null:new Observer(apply)
    observer?.observe(desk)
    const unsubscribe=onFontsLoaded(root.ownerDocument.fonts,()=>{
      lastWidth=measurement.current=undefined
      apply()
    })
    return ()=>{
      unsubscribe()
      observer?.disconnect()
      shell.style.removeProperty('--lh-question-width')
    }
  },[dock,hasOptions,collapsed])
  useLayoutEffect(()=>{
    if(!reading.current)return
    const {anchors,focus}=reading.current
    reading.current=null
    restoreReadingPosition(anchors)
    if(focus&&dock.current.getRootNode().activeElement===focus)
      scrollNearest(focus.closest('[data-dock-scroll-area]'),focus)
  },[dock,layout])
  return layout
}
