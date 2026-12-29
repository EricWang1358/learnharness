import React,{useRef,useState} from 'react'
import {MoveHorizontal,RotateCcw} from 'lucide-react'
import {weekday,level,parts} from '../../dsh-plugin/src/heatmap.js'

const initialAngle=32
const labels=['一','二','三','四','五','六','日']
const corners=[[-1,-1],[1,-1],[1,1],[-1,1]]
const num=x=>Math.round(x*10)/10
const points=ring=>ring.map(([x,y])=>num(x)+','+num(y)).join(' ')

// Orthographic projection. Sort the footprint centers back to front, then
// draw only the two faces towards the viewer. Heights use a linear scale.
function project(dates,days,max,angle){
  const theta=angle*Math.PI/180, c=Math.cos(theta), s=Math.sin(theta)
  const first=weekday(dates[0])
  const weeks=Math.ceil((dates.length+first)/7)
  const unit=Math.min(80,628/(7*Math.abs(c)+weeks*Math.abs(s)))
  const pitch=.48
  const plane=(x,y)=>[(x*c-y*s)*unit,(x*s+y*c)*unit*pitch]
  const plate=corners.map(([x,y])=>plane(x*.454,y*.454))
  const tiles=dates.map((date,i)=>{
    const index=i+first, col=index%7, week=Math.floor(index/7)
    const [x,y]=plane(col-3,week-(weeks-1)/2)
    const count=days.get(date)?.total??0
    const height=max?count*164/max:0
    return {date,x,y,height,count,col}
  }).sort((a,b)=>a.y-b.y)
  const span=Math.max(...plate.map(p=>p[1]))
  const top=Math.min(...tiles.map(tile=>tile.y-tile.height))-span
  const bottom=tiles.at(-1).y+span
  const scale=Math.min(1,376/(bottom-top))
  const center=245-(bottom+top)*scale/2
  const lines=[]
  for(let i=-3;i<=4;i++)lines.push([plane(i-.5,-weeks/2-.4),plane(i-.5,weeks/2+.4)])
  for(let i=0;i<=weeks;i++)lines.push([plane(-3.9,i-weeks/2),plane(3.9,i-weeks/2)])
  return {tiles,plate,center,plane,weeks,lines,span,scale}
}

function Block({tile,plate,max,selected,hovered,onHover,obscures}){
  const {date,x,y,height,count}=tile
  const sides=plate.map(([ax,ay],i)=>{
    const [bx,by]=plate[(i+1)%4]
    if(bx>=ax)return null
    const face=[[ax,ay-height],[bx,by-height],[bx,by+5],[ax,ay+5]]
    const bands=[]
    for(let z=0;z<height-1;z+=12)bands.push('M'+num(ax)+','+num(ay-z)+'L'+num(bx)+','+num(by-z))
    return <g key={i}>
      <polygon points={points(face)} fill={by>ay?'var(--left)':'var(--right)'}/>
      <path d={bands.join(' ')} fill="none" stroke="var(--band)" strokeWidth="1"/>
    </g>
  })
  return <g transform={'translate('+num(x)+' '+num(y)+')'} data-day={date}
    className={'hm-block hm-q'+level(count,max)+(selected?' hm-picked':'')+(hovered?' hm-hover':'')}
    opacity={obscures ? .24 : 1} onPointerEnter={onHover}>
    {sides}
    <g className="hm-cap" transform={'translate(0 '+num(-height)+')'}>
      <polygon points={points(plate)} strokeWidth={selected||hovered?2:1} strokeLinejoin="round"/>
      <text textAnchor="middle" y="5">{Number(date.slice(-2))}</text>
    </g>
  </g>
}

export function Terrain({dates,days,high,cursor,pick,move,today}){
  const [angle,setAngle]=useState(initialAngle)
  const drag=useRef(null)
  const [hover,setHover]=useState(null)
  const {tiles,plate,center,plane,weeks,lines,span,scale}=project(dates,days,high,angle)
  const selected=tiles.find(t=>t.date===cursor)
  const chosen=tiles.find(t=>t.date===(hover||cursor))??tiles.find(t=>t.date===cursor)
  const x=Math.max(-278,Math.min(278,chosen.x)), y=chosen.y-chosen.height-span
  const [,month,day]=parts(chosen.date)
  function start(event){
    if(event.button!==0 || !event.isPrimary)return
    const date=event.target.closest('[data-day]')?.dataset.day
    drag.current={x:event.clientX,angle,id:event.pointerId,date}
    event.currentTarget.setPointerCapture(event.pointerId)
    setHover(null)
  }
  function rotate(event){
    const d=drag.current
    if(!d || d.id!==event.pointerId)return
    const dx=event.clientX-d.x
    if(Math.abs(dx)>4)d.moved=true
    if(d.moved)setAngle(d.angle+dx*.42)
  }
  function end(event){
    const d=drag.current
    if(!d || d.id!==event.pointerId)return
    drag.current=null
    if(!d.moved && d.date && d.date<=today)pick(d.date)
  }
  return <div className="hm-terrain">
    <svg className="hm-map" viewBox="0 0 720 470" role="application" tabIndex={0}
      aria-label={'立体月历，'+cursor+'，'+(days.get(cursor)?.total??0)+' 次作答。方向键选择日期，按住 Shift 和左右键旋转。'}
      onKeyDown={e=>{
        if(e.shiftKey && ['ArrowLeft','ArrowRight'].includes(e.key)){
          e.preventDefault()
          setAngle(a=>a+(e.key==='ArrowLeft'?-15:15))
        }else{setHover(null);move(e)}
      }}
      onPointerDown={start} onPointerMove={rotate} onPointerUp={end}
      onLostPointerCapture={()=>{drag.current=null}} onPointerLeave={()=>setHover(null)}>
      <g transform={'translate(360 '+num(center)+') scale('+scale+')'} aria-hidden="true">
        <g fill="none" stroke="var(--rule)">
          {lines.map((line,i)=><polyline key={i} points={points(line)}/>)}
        </g>
        {labels.map((letter,i)=>{
          const [lx,ly]=plane(i-3,Math.cos(angle*Math.PI/180)>0?weeks/2+.32:-weeks/2-.32)
          return <text key={i} className="hm-axis" textAnchor="middle" x={lx} y={ly+5}>{letter}</text>
        })}
        {tiles.map(t=><Block key={t.date} tile={t} max={high} plate={plate} selected={cursor===t.date}
          obscures={t.y>selected.y && Math.abs(t.x-selected.x)<span*1.8 &&
            t.y-t.height<selected.y-selected.height+span*.8 && t.date!==hover}
          hovered={t.date===hover} onHover={e=>{if(!drag.current && e.pointerType==='mouse')setHover(t.date)}}/>)}
        <g className="hm-tag" pointerEvents="none">
          <path d={'M'+chosen.x+','+y+' L'+x+','+(y-19)} stroke="currentColor"/>
          <circle cx={chosen.x} cy={y} r="2.5" fill="currentColor"/>
          <rect x={x-72} y={y-47} width="144" height="29" rx="6" fill="currentColor"/>
          <text textAnchor="middle" x={x} y={y-27}>{month}月{day}日 · {chosen.count} 次</text>
        </g>
      </g>
    </svg>
    <div className="hm-drag"><MoveHorizontal size={15}/>拖动旋转
      <button type="button" onClick={()=>{setAngle(initialAngle);setHover(null)}} aria-label="复位视角" title="复位视角"><RotateCcw size={14}/></button>
    </div>
  </div>
}
