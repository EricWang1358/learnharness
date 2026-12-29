import React,{useId,useRef,useState} from 'react'
import {RotateCcw} from 'lucide-react'
import {weekday,level} from '../../dsh-plugin/src/heatmap.js'

const initialAngle=-6
const elevation=70
const depth=Math.sin(elevation*Math.PI/180)
const num=x=>Math.round(x*100)/100
const pitchX=96,pitchY=74
const fmt=n=>n.toLocaleString('zh-CN')

// Orthographic view of the same Monday-first grid as the flat calendar.
// Every active tile has the same thin base. Blue intensity encodes volume.
function project(dates,angle){
  const theta=angle*Math.PI/180,c=Math.cos(theta),s=Math.sin(theta)
  const start=weekday(dates[0])
  const weeks=Math.ceil((dates.length+start)/7)
  const cells=dates.map((date,i)=>{
    const x=((i+start)%7-3)*pitchX,y=(Math.floor((i+start)/7)-(weeks-1)/2)*pitchY
    return {date,x:x*c-y*s,y:(x*s+y*c)*depth}
  }).sort((a,b)=>a.y-b.y)
  const halfWidth=3.5*pitchX,halfHeight=weeks*pitchY/2
  // Bound the whole orbit, including the cells in the first and last rows.
  // A smooth fit avoids sudden scale changes at compass directions.
  const orbit=Math.hypot(halfWidth/1.3,halfHeight)*depth
  const zoom=Math.min(1,246/orbit)/Math.hypot(c,1.3*s)
  const matrix=[c,s*depth,-s,c*depth,0,0].join(' ')
  return {cells,zoom,matrix}
}

function Tile({cell,count,high,cursor,today,matrix,gradient,onHover}){
  const {date,x,y}=cell
  const selected=date===cursor
  const shape={x:-43,y:-31,width:86,height:62,rx:9}
  return <g transform={'translate('+num(x)+' '+num(y)+')'} data-day={date}
    className={'hm-block hm-q'+level(count,high)+(selected?' hm-picked':'')}
    data-future={date>today} onPointerEnter={onHover}>
    {count>0&&<g transform="translate(0 4)">
      <rect {...shape} transform={'matrix('+matrix+')'} fill="var(--base)"/>
    </g>}
    <g className="hm-cap" transform={'matrix('+matrix+')'}>
      <rect {...shape} fill="var(--value)"/>
      {count>0&&<rect {...shape} fill={'url(#'+gradient+')'}/>}
      <rect {...shape} className="hm-bevel" fill="none" vectorEffect="non-scaling-stroke"/>
    </g>
    <text textAnchor="middle" y={count?-4:6}>{Number(date.slice(-2))}</text>
    {count>0&&<text textAnchor="middle" className="hm-volume" y="16">{fmt(count)}</text>}
  </g>
}

export function Terrain({dates,days,high,cursor,pick,move,today}){
  const gradient=useId().replace(/[^a-zA-Z0-9_-]/g,'')+'-surface'
  const [angle,setAngle]=useState(initialAngle)
  const drag=useRef(null)
  const [hover,setHover]=useState(null)
  const {cells,zoom,matrix}=project(dates,angle)
  const tip=cells.find(t=>t.date===hover)
  function start(event){
    if(event.button!==0 || !event.isPrimary || drag.current)return
    const date=event.target.closest('[data-day]')?.dataset.day
    const width=event.currentTarget.getBoundingClientRect().width
    drag.current={x:event.clientX,angle,id:event.pointerId,date,rate:205/Math.max(470,width)}
    event.currentTarget.setPointerCapture(event.pointerId)
    setHover(null)
  }
  function rotate(event){
    const d=drag.current
    if(!d || d.id!==event.pointerId)return
    const dx=event.clientX-d.x
    if(Math.abs(dx)>4)d.moved=true
    // Positive screen Y points towards us, so decreasing the azimuth moves
    // the front edge to the right. Drag displacement is in CSS pixels.
    if(d.moved)setAngle((d.angle-dx*d.rate)%360)
  }
  function end(event){
    const d=drag.current
    if(!d || d.id!==event.pointerId)return
    rotate(event)
    drag.current=null
    if(!d.moved && d.date && d.date<=today)pick(d.date)
  }
  function cancel(event){
    if(drag.current?.id===event.pointerId)drag.current=null
  }
  return <div className="hm-terrain">
    <svg className="hm-map" viewBox="0 0 720 516" data-elevation={elevation} role="application" tabIndex={0}
      aria-label={'立体月历，'+cursor+'，'+(days.get(cursor)?.total??0)+' 次作答。方向键选择日期，按住 Shift 和左右键旋转。'}
      onKeyDown={e=>{
        setHover(null)
        if(e.shiftKey && ['ArrowLeft','ArrowRight'].includes(e.key)){
          e.preventDefault()
          e.stopPropagation()
          setAngle(a=>(a+(e.key==='ArrowRight'?-15:15))%360)
        }else move(e)
      }}
      onPointerDown={start} onPointerMove={rotate} onPointerUp={end} onPointerCancel={cancel}
      onLostPointerCapture={cancel} onPointerLeave={()=>setHover(null)}>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#fff" stopOpacity=".18"/>
          <stop offset="1" stopColor="#0a84ff" stopOpacity=".08"/>
        </linearGradient>
      </defs>
      <g transform={'translate(360 258) scale('+zoom+')'} aria-hidden="true">
        {cells.map(cell=><Tile key={cell.date} cell={cell} count={days.get(cell.date)?.total??0}
          {...{high,cursor,today,matrix,gradient}}
          onHover={e=>{if(!drag.current&&e.pointerType==='mouse')setHover(cell.date)}}/>)}
      </g>
      {tip&&<g className="hm-tag" pointerEvents="none"
        transform={'translate('+Math.max(83,Math.min(637,360+tip.x*zoom))+' '+(258+tip.y*zoom+(tip.y*zoom<-172?67:-63))+')'}>
        <rect x="-80" y="-16" width="160" height="32" rx="9"/>
        <text textAnchor="middle" y="5">{Number(hover.slice(5,7))}月{Number(hover.slice(-2))}日 · {fmt(days.get(hover)?.total??0)} 次</text>
      </g>}
    </svg>
    <button type="button" className="hm-reset" onClick={()=>{setAngle(initialAngle);setHover(null)}}
      aria-label="复位视角" title="复位视角"><RotateCcw size={16}/></button>
  </div>
}
