import React,{useId,useRef,useState} from 'react'
import {MoveHorizontal,RotateCcw} from 'lucide-react'
import {weekday,parts} from '../../dsh-plugin/src/heatmap.js'

const initialAngle=28
const corners=[[-1,-1],[1,-1],[1,1],[-1,1]]
const num=x=>Math.round(x*100)/100
const point=([x,y])=>num(x)+','+num(y)
const points=ring=>ring.map(point).join(' ')
const between=([x,y],[a,b],t)=>[x+(a-x)*t,y+(b-y)*t]
const raised=([x,y],height)=>[x,y-height]
const lift=96

// Work in a constant coordinate frame for the entire gesture. Changing the
// scale or center with the angle makes nearby dates slip away from the hand.
function project(dates,days,max,angle){
  const theta=angle*Math.PI/180, c=Math.cos(theta), s=Math.sin(theta)
  const first=weekday(dates[0])
  const weeks=Math.ceil((dates.length+first)/7)
  const unit=648/Math.hypot(7,weeks)
  const cells=dates.map((date,i)=>{
    const index=i+first, col=index%7-3, row=Math.floor(index/7)-(weeks-1)/2
    const count=days.get(date)?.total??0
    const radius=unit*Math.hypot(Math.abs(col)+.408,Math.abs(row)+.408)
    return {date,col,row,radius,height:max?count*lift/max:0,count}
  })
  // Fit the entire orbit once. Reserve space above the tallest possible
  // silhouette for the value tag and below it for the front edge.
  const radius=Math.max(...cells.map(t=>t.radius))
  const depth=Math.min(.52,...cells.map(t=>(425-60-t.height)/(radius+t.radius)))
  const ceiling=Math.max(...cells.map(t=>t.radius*depth+t.height))
  const center=(425+52+ceiling-radius*depth)/2
  const plane=(x,y)=>[(x*c-y*s)*unit,(x*s+y*c)*unit*depth]
  const tiles=cells.map(t=>{
    const [x,y]=plane(t.col,t.row)
    return {...t,x,y}
  }).sort((a,b)=>a.y-b.y)
  const plate=corners.map(([x,y])=>plane(x*.408,y*.408))
  return {tiles,plate,unit,center,span:Math.max(...plate.map(p=>p[1]))}
}

function bevel(plate){
  return plate.map((p,i)=>{
    const a=between(p,plate[(i+3)%4],.09),b=between(p,plate[(i+1)%4],.09)
    return (i?'L':'M')+point(a)+'Q'+point(p)+' '+point(b)
  }).join(' ')+'Z'
}

function Glass({id}){
  return <defs>
    <linearGradient id={id+'-left'} x1="0" y1="1" x2=".2" y2="0">
      <stop stopColor="#387ee8" stopOpacity=".47"/>
      <stop offset=".74" stopColor="#63c2ff" stopOpacity=".72"/>
      <stop offset="1" stopColor="#c6f7ff" stopOpacity=".92"/>
    </linearGradient>
    <linearGradient id={id+'-right'} x1=".9" y1="1" x2=".65" y2="0">
      <stop stopColor="#214cb5" stopOpacity=".52"/>
      <stop offset=".78" stopColor="#228bf1" stopOpacity=".63"/>
      <stop offset="1" stopColor="#79d5ff" stopOpacity=".92"/>
    </linearGradient>
    <linearGradient id={id+'-cap'} x1=".1" y1="0" x2=".86" y2="1">
      <stop stopColor="#f1feff"/>
      <stop offset=".44" stopColor="#aeebff"/>
      <stop offset="1" stopColor="#65baff"/>
    </linearGradient>
    <linearGradient id={id+'-edge'} x1="0" y1="0" x2="0" y2="1">
      <stop stopColor="#f4ffff"/>
      <stop offset="1" stopColor="#91ddff" stopOpacity=".12"/>
    </linearGradient>
    <radialGradient id={id+'-pool'}>
      <stop stopColor="var(--shine)" stopOpacity=".42"/>
      <stop offset="1" stopColor="var(--shine)" stopOpacity="0"/>
    </radialGradient>
  </defs>
}

function Block({tile,plate,unit,id,selected,hovered,onHover,obscures,hiddenLabel,future}){
  const {date,x,y,height,count}=tile
  const glass='url(#'+id+'-'
  const sides=count>0&&plate.map((a,i)=>{
    const b=plate[(i+1)%4]
    if(b[0]>=a[0]-.01)return null
    const top=raised(a,height),end=raised(b,height)
    return <g key={i}>
      <polygon points={points([top,end,b,a])} fill={glass+(b[1]>a[1]?'left)':'right)')}/>
      <line x1={a[0]} x2={a[0]} y1={top[1]} y2={a[1]} stroke={glass+'edge)'} strokeOpacity=".86"/>
      <line x1={b[0]} x2={b[0]} y1={end[1]} y2={b[1]} stroke={glass+'edge)'} strokeOpacity=".58"/>
    </g>
  })
  return <g transform={'translate('+num(x)+' '+num(y)+')'} data-day={date}
    className={'hm-block'+(count?' hm-ice':'')+(selected?' hm-picked':'')+(hovered?' hm-hover':'')}
    opacity={obscures ? .24 : future ? .46 : 1} onPointerEnter={onHover}>
    {count>0&&<ellipse rx={unit*.86} ry={unit*.39} cy="4" fill={glass+'pool)'} pointerEvents="none"/>}
    {count>0&&<polygon points={points(plate)} fill="var(--ice-base)" stroke="var(--ice-line)"/>}
    {sides}
    <g className="hm-cap" transform={'translate(0 '+num(-height)+')'}>
      {count?<polygon points={points(plate)} fill={selected?'var(--ice-tip)':glass+'cap)'}
        stroke="var(--ice-rim)" strokeWidth={selected||hovered?2:1} strokeLinejoin="round"/>:
        <path d={bevel(plate)} fill="var(--tile)" stroke="var(--tile-edge)" strokeWidth="1"/>}
      {(!hiddenLabel||selected||hovered)&&<text textAnchor="middle" y="5">{Number(date.slice(-2))}</text>}
    </g>
  </g>
}

// The rail never rotates. Every date remains reachable, even when it is
// exactly behind a taller column. Its rows match the date buttons in order.
function DateRail({dates,days,high,cursor,today,pick,hover,preview}){
  const rail=useRef(null)
  return <div className="hm-rail" ref={rail} role="group" aria-label="逐日作答" onPointerLeave={()=>preview(null)}>
    {dates.map((date,i)=>{
      const count=days.get(date)?.total??0
      const label=Number(date.slice(5,7))+'月'+(i+1)+'日，'+count+' 次作答'
      return <button key={date} type="button" data-rail={date} data-active={count>0} title={label} aria-label={label}
        aria-pressed={date===cursor} disabled={date>today} tabIndex={date===cursor?0:-1}
        data-over={hover===date} onPointerEnter={e=>{if(e.pointerType==='mouse')preview(date)}}
        onClick={()=>pick(date)} onKeyDown={e=>{
          if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return
          e.preventDefault()
          e.stopPropagation()
          const next=e.key==='Home'?0:e.key==='End'?dates.findLastIndex(d=>d<=today):i+(e.key==='ArrowLeft'?-1:1)
          if(dates[next] && dates[next]<=today){
            preview(null)
            pick(dates[next])
            rail.current.children[next].focus()
          }
        }}>
        <i style={{height:count?Math.max(3,20*count/high):2}}/>{i+1}
      </button>
    })}
  </div>
}

export function Terrain({dates,days,high,cursor,pick,move,today}){
  const id=useId().replace(/[^a-zA-Z0-9_-]/g,'')
  const [angle,setAngle]=useState(initialAngle)
  const drag=useRef(null)
  const [hover,setHover]=useState(null)
  const {tiles,plate,unit,center,span}=project(dates,days,high,angle)
  const chosen=tiles.find(t=>t.date===(hover||cursor))
  const [,month,day]=parts(chosen.date)
  const tagX=Math.max(-270,Math.min(270,chosen.x))
  const tip=chosen.y-chosen.height-span-3
  const tagY=Math.min(tip-18,...tiles.filter(t=>Math.abs(t.x-tagX)<114).map(t=>t.y-t.height-span-10))
  const covers=(front,back)=>front.y>back.y && front.height>0 &&
    Math.abs(front.x-back.x)<unit*.58 && front.y-front.height<back.y-back.height+span*.8
  function start(event){
    if(event.button!==0 || !event.isPrimary || drag.current)return
    const date=event.target.closest('[data-day]')?.dataset.day
    const width=event.currentTarget.getBoundingClientRect().width
    drag.current={x:event.clientX,angle,id:event.pointerId,date,rate:205/Math.max(280,width)}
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
    <svg className="hm-map" viewBox="0 0 700 425" role="application" tabIndex={0}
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
      <Glass id={id}/>
      <g transform={'translate(350 '+num(center)+')'} aria-hidden="true">
        {tiles.map(t=><Block key={t.date} tile={t} unit={unit} id={id} plate={plate} selected={cursor===t.date}
          obscures={covers(t,chosen)} hiddenLabel={tiles.some(other=>covers(other,t))}
          future={t.date>today} hovered={t.date===hover}
          onHover={e=>{if(!drag.current && e.pointerType==='mouse')setHover(t.date)}}/>)}
        <g className="hm-tag" pointerEvents="none">
          <path d={'M'+chosen.x+','+tip+' L'+tagX+','+tagY} fill="none" stroke="currentColor"/>
          <circle cx={chosen.x} cy={tip} r="2.8" fill="currentColor"/>
          <rect x={tagX-73} y={tagY-29} width="146" height="29" rx="7"/>
          <text textAnchor="middle" x={tagX} y={tagY-9}>{month}月{day}日 · {chosen.count} 次</text>
        </g>
      </g>
    </svg>
    <div className="hm-drag"><MoveHorizontal size={15}/>拖动旋转
      <button type="button" onClick={()=>{setAngle(initialAngle);setHover(null)}} aria-label="复位视角" title="复位视角"><RotateCcw size={14}/></button>
    </div>
    <DateRail dates={dates} days={days} high={high} cursor={cursor} today={today}
      pick={pick} hover={hover} preview={setHover}/>
  </div>
}
