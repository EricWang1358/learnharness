import React,{memo,useId,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {RotateCcw} from 'lucide-react'
import {level} from '../../dsh-plugin/src/heatmap.js'
import {homeView,monthScene} from '../../dsh-plugin/src/heatmap-geometry.js'

const fmt=n=>n.toLocaleString('zh-CN')
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n))
const position=(x,y)=>'translate('+x+' '+y+')'
const dateAt=el=>el?.closest?.('[data-day]')?.dataset.day
const material=(id,name)=>'url(#'+id+name+')'
// A brief crossing of the unpainted space between two projected faces is
// still part of one preview. Never delay a new hit or leaving the chart.
const gapGraceMs=130

// Reflection travels across the upper bevel while the refraction remains
// strongest at the foot. No filter, backdrop copy or animated render loop.
function Materials({id,angle}){
  const sweep=.5+.3*Math.sin(angle*Math.PI/90)
  return <defs>
    <radialGradient id={id+'pool'} cx=".42" cy=".33" r=".79">
      <stop stopColor="#75caff" stopOpacity="0"/>
      <stop offset=".56" stopColor="#0081f6" stopOpacity=".02"/>
      <stop offset=".83" stopColor="#30b9ff" stopOpacity=".31"/>
      <stop offset=".96" stopColor="#8be8ff" stopOpacity=".75"/>
      <stop offset="1" stopColor="#e8fdff" stopOpacity=".8"/>
    </radialGradient>
    <linearGradient id={id+'face'} x1="0" y1="0" x2=".35" y2="1">
      <stop stopColor="#effcff" stopOpacity=".37"/>
      <stop offset=".16" stopColor="#8bdcff" stopOpacity=".06"/>
      <stop offset=".55" stopColor="#238bdc" stopOpacity=".025"/>
      <stop offset=".93" stopColor="#55c5ff" stopOpacity=".11"/>
      <stop offset="1" stopColor="#c5faff" stopOpacity=".42"/>
    </linearGradient>
    <linearGradient id={id+'rim'} x2="1" y2=".4">
      <stop stopColor="#75ceff" stopOpacity=".36"/>
      <stop offset={sweep-.18} stopColor="#d3f6ff" stopOpacity=".84"/>
      <stop offset={sweep} stopColor="white"/>
      <stop offset={sweep+.18} stopColor="#8ad9ff" stopOpacity=".44"/>
      <stop offset="1" stopColor="#d1f5ff" stopOpacity=".88"/>
    </linearGradient>
    <linearGradient id={id+'light'} x1="0" y1="0" x2="1" y2=".08">
      <stop stopColor="#e7fbff" stopOpacity=".93"/>
      <stop offset=".085" stopColor="#58d8ff" stopOpacity=".05"/>
      <stop offset={sweep} stopColor="#0365c5" stopOpacity="0"/>
      <stop offset=".86" stopColor="#81efff" stopOpacity=".21"/>
      <stop offset=".94" stopColor="#c5f7ff" stopOpacity=".84"/>
      <stop offset="1" stopColor="#125284" stopOpacity=".4"/>
    </linearGradient>
    <linearGradient id={id+'wall'} x1="0" y1="0" x2="0" y2="1">
      <stop stopColor="#c0f4ff" stopOpacity=".43"/>
      <stop offset=".16" stopColor="#04315e" stopOpacity=".64"/>
      <stop offset=".56" stopColor="#04356f" stopOpacity=".36"/>
      <stop offset=".87" stopColor="#249bf2" stopOpacity=".37"/>
      <stop offset="1" stopColor="#9adcff" stopOpacity=".65"/>
    </linearGradient>
    <linearGradient id={id+'sky'} x1=".2" y1="0" x2={sweep} y2="1">
      <stop stopColor="#fff" stopOpacity=".29"/>
      <stop offset=".19" stopColor="#b2edff" stopOpacity=".12"/>
      <stop offset=".2" stopColor="#c7f0ff" stopOpacity=".01"/>
      <stop offset=".72" stopColor="#c7f0ff" stopOpacity="0"/>
      <stop offset=".96" stopColor="#eafaff" stopOpacity=".13"/>
    </linearGradient>
  </defs>
}

const Tile=memo(function Tile({cell,high,selected,highlighted,today,id,zoom,rowPitch}){
  const {date,count,z,x,y,scale,cap,base,inset,front,rear,highlights,foot,edge}=cell
  const future=date>today
  const shape=level(count,high)
  const value=fmt(count)
  const compact=zoom<.68
  const unit=scale*Math.min(1.23,Math.max(1,.72/zoom))
  const offset=Math.min(15,(rowPitch-14)*.2)*scale
  const size=Math.min(compact?26:27,68/(value.length*.58))
  const rim=material(id,'rim')
  return <g transform={position(x,y)} data-day={date} data-height={z} data-future={future}
    className={'hm-block hm-q'+shape+(selected?' hm-picked':'')+(highlighted?' hm-preview':'')}>
    {count>0&&<>
      <path d={base} transform="translate(0 3)" className="hm-contact"/>
      <path d={base} className="hm-glass-base"/>
      <path d={rear} className="hm-back-wall"/>
      <path d={front} className="hm-glass-side" fill={material(id,'wall')}/>
      <path d={front} fill={material(id,'light')}/>
      <path d={highlights} className="hm-glint"/>
      <path d={foot} className="hm-refraction" fill={rim}/>
      <path d={edge} fill="none" stroke={rim} className="hm-foot-edge"/>
    </>}
    <g className="hm-cap">
      <path d={cap} className={count?'hm-glass-top':'hm-rest'}/>
      {count>0&&<>
        <path d={cap} fill={material(id,'face')}/>
        <path d={cap} fill={material(id,'pool')}/>
        <path d={inset} fill={material(id,'sky')} className="hm-lens"/>
        <path d={cap} fill="none" stroke={rim} className="hm-rim"/>
      </>}
      <path d={cap} className="hm-bevel" fill="none"/>
    </g>
    {count?<g className="hm-label">
      <text x={-17*scale} y={-offset} textAnchor="middle" dy=".34em"
        style={{fontSize:(compact?16:14)*unit}}>{Number(date.slice(-2))}日</text>
      <text x={value.length>3?0:9*scale} y={offset*.78} dy=".34em" textAnchor="middle"
        className="hm-volume" style={{fontSize:size*unit}}>{value}</text>
    </g>:<text textAnchor="middle" dy=".34em" style={{fontSize:(compact?18:16)*unit}}>{Number(date.slice(-2))}</text>}
    {date===today&&<circle className="hm-now" cx={22*scale} cy={-offset} r={2.5*scale}/>}
  </g>
})

function useFrame(ref){
  const [size,setSize]=useState({width:720,height:470})
  useLayoutEffect(()=>{
    const node=ref.current,Observer=node.ownerDocument.defaultView.ResizeObserver
    if(!Observer)return
    const resize=({width,height})=>{
      if(width>0&&height>0)setSize(s=>s.width===width&&s.height===height?s:{width,height})
    }
    resize(node.getBoundingClientRect())
    const observer=new Observer(([e])=>resize(e.contentRect))
    observer.observe(node)
    return ()=>observer.disconnect()
  },[ref])
  return size
}

export function Terrain({dates,days,high,cursor,pick,move,today,preview,inspect}){
  const id=useId().replace(/[^a-zA-Z0-9_-]/g,'')+'-ice-'
  const [view,setView]=useState(homeView)
  const drag=useRef(null),map=useRef(null),stopped=useRef(false)
  const gap=useRef(null)
  function cancelGap(){
    if(gap.current!==null)clearTimeout(gap.current)
    gap.current=null
  }
  useLayoutEffect(()=>cancelGap,[])
  function clearPreview(){
    cancelGap()
    inspect(null)
  }
  const {width,height}=useFrame(map)
  const scene=useMemo(()=>monthScene(dates,days,high,view.elevation,width,height),
    [dates,days,high,view.elevation,width,height])
  const {cells,zoom,origin,rowPitch}=useMemo(()=>scene(view.angle),[scene,view.angle])
  function hover(e){
    if(e.pointerType!=='mouse'||drag.current||stopped.current)return
    const day=dateAt(e.target)
    if(!day){
      if(preview&&gap.current===null)gap.current=setTimeout(clearPreview,gapGraceMs)
      return
    }
    cancelGap()
    inspect(day<=today&&day!==cursor?day:null)
  }
  function start(e){
    if(e.button!==0 || !e.isPrimary || drag.current)return
    const rate=176/Math.max(470,e.currentTarget.getBoundingClientRect().width)
    drag.current={x:e.clientX,y:e.clientY,view,id:e.pointerId,date:dateAt(e.target),rate}
    e.currentTarget.setPointerCapture(e.pointerId)
    cancelGap()
  }
  function rotate(e){
    const d=drag.current
    if(!d){
      stopped.current=false
      hover(e)
      return
    }
    if(d.id!==e.pointerId)return
    const dx=e.clientX-d.x,dy=e.clientY-d.y
    if(!d.moved&&Math.hypot(dx,dy)>4){
      d.moved=true
      clearPreview()
    }
    // The front edge follows the pointer. Pulling down raises the camera.
    if(d.moved)setView({angle:(d.view.angle-dx*d.rate)%360,
      elevation:clamp(d.view.elevation+dy*.09,65,78)})
  }
  function end(e){
    const d=drag.current
    if(!d || d.id!==e.pointerId)return
    rotate(e)
    drag.current=null
    stopped.current=true
    if(!d.moved&&d.date&&d.date<=today)pick(d.date)
    else clearPreview()
  }
  function cancel(e){
    if(drag.current?.id===e.pointerId){
      drag.current=null
      stopped.current=true
      clearPreview()
    }
  }
  function key(e){
    clearPreview()
    stopped.current=true
    if(e.shiftKey&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)){
      e.preventDefault()
      e.stopPropagation()
      const dx=e.key==='ArrowRight'?-15:e.key==='ArrowLeft'?15:0
      const dy=e.key==='ArrowUp'?2:e.key==='ArrowDown'?-2:0
      setView(v=>({angle:(v.angle+dx)%360,elevation:clamp(v.elevation+dy,65,78)}))
    }else move(e)
  }
  return <div ref={map} className="hm-terrain">
    <svg className="hm-map" viewBox={'0 0 '+width+' '+height} data-elevation={view.elevation} role="application" tabIndex={0}
      aria-label={'立体月历，'+cursor+'，'+(days.get(cursor)?.total??0)+' 次作答。方向键选择日期，按住 Shift 和方向键旋转或调整俯角。'}
      onKeyDown={key} onBlur={clearPreview} onPointerOver={hover}
      onPointerDown={start} onPointerMove={rotate} onPointerUp={end} onPointerCancel={cancel}
      onLostPointerCapture={cancel} onPointerLeave={clearPreview}>
      <Materials id={id} angle={view.angle}/>
      <g transform={position(...origin)+' scale('+zoom+')'} aria-hidden="true">
        {cells.map(cell=><Tile key={cell.date} cell={cell} selected={cell.date===cursor} highlighted={cell.date===preview}
          {...{high,today,id,zoom,rowPitch}}/>)}
      </g>
    </svg>
    <button type="button" className="hm-reset" onClick={()=>{setView(homeView);clearPreview()}}
      aria-label="复位视角" title="复位视角"><RotateCcw size={16}/></button>
  </div>
}
