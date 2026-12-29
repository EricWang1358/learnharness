import React,{useRef} from 'react'
import {ChevronLeft,ChevronRight} from 'lucide-react'
import {blankDay,daysOf,level,offsetDay,parts,two,weekday} from '../../dsh-plugin/src/heatmap.js'

const week='一二三四五六日'
const fmt=n=>n.toLocaleString('zh-CN')
const forDate=day=>Number(day.slice(5,7))+'月'+Number(day.slice(-2))+'日'
export const dateLabel=day=>forDate(day)+' · 周'+week[weekday(day)]
const deltas={ArrowLeft:-1,ArrowRight:1,ArrowDown:7,ArrowUp:-7}

export function Calendar({year,dates,days,high,cursor,today,pick,move}){
  const grid=useRef(null)
  const [y]=parts(cursor)
  function cell(day){
    const n=days.get(day)?.total??0
    const label=dateLabel(day)+'，'+n+' 次作答'
    return <button key={day} type="button" title={label} aria-label={label} data-date={day}
      className={'hm-day hm-q'+level(n,high)} aria-current={day===today?'date':undefined}
      disabled={day>today} aria-pressed={cursor===day} tabIndex={cursor===day?0:-1} onClick={()=>pick(day)}>
      {!year&&<><span>{Number(day.slice(-2))}</span>{n>0&&<strong>{fmt(n)}</strong>}</>}
    </button>
  }
  function onKey(e){
    if(!move(e))return
    const win=e.currentTarget.ownerDocument.defaultView
    win.requestAnimationFrame(()=>grid.current?.querySelector('[aria-pressed=true]')?.focus())
  }
  return <div ref={grid} className={year?'hm-year':'hm-month'} onKeyDown={onKey}
    role="group" aria-label={year?'年度作答日历':'月度作答日历'}>
    {year?<div>
      <div className="hm-yrow"><span/>{Array.from({length:31},(_,i)=><span key={i}>{i===0||(i+1)%5===0?i+1:''}</span>)}</div>
      {Array.from({length:12},(_,i)=><div className="hm-yrow" key={i}>
        <span>{i+1}月</span>{daysOf(y,i+1).map(cell)}
      </div>)}
    </div>:<>
      {[...week].map(letter=><span key={letter}>周{letter}</span>)}
      {Array.from({length:weekday(dates[0])},(_,i)=><span key={i}/>)}
      {dates.map(cell)}
    </>}
  </div>
}

export function moveDate(event,cursor,year,pick){
  if(event.altKey||event.metaKey||event.ctrlKey||!(event.key in deltas))return false
  let next=offsetDay(cursor,deltas[event.key])
  if(year && (event.key==='ArrowUp'||event.key==='ArrowDown')){
    const [y,m,d]=parts(cursor)
    const month=daysOf(y,m+(event.key==='ArrowUp'?-1:1))
    next=month[d-1]??month.at(-1)
  }
  event.preventDefault()
  event.stopPropagation()
  pick(next)
  return true
}

function Breakdown({title,type,items}){
  const total=items.reduce((sum,[,count])=>sum+count,0)
  return <section className={'hm-breakdown hm-'+type} aria-label={title}>
    <h3>{title}</h3>
    <div className="hm-bar" aria-hidden="true">
      {total>0&&items.map(([label,count,tone])=>count>0?<i key={label} style={{flexGrow:count}} data-group={tone}/>:null)}
    </div>
    <div className="hm-keys">
      {items.map(([label,count,tone])=><div key={label} data-group={tone}>
        <i aria-hidden="true"/><span>{label}</span><b>{fmt(count)}</b>
        <span className="hm-percent">{total?Math.round(100*count/total)+'%':'—'}</span>
      </div>)}
    </div>
  </section>
}

function HourChart({day,hour,setHour}){
  const max=Math.max(1,...day.hours.map(h=>h.total))
  const peak=day.hours.findIndex(b=>b.total===max)
  const active=hour===null?day:day.hours[hour]
  return <>
    <div className="hm-hour-title">
      <strong>{hour===null?'全天分布':two(hour)+':00 – '+two(hour+1)+':00'}</strong>
      {hour===null?<span>{peak<0?'每小时作答量':'峰值 '+two(peak)+':00 · '+fmt(max)+' 次'}</span>:
        <button type="button" onClick={()=>setHour(null)}>{active.total} 次 · 看全天</button>}
    </div>
    <div className="hm-hours" role="group" aria-label="选择小时查看明细">
      {day.hours.map((bin,i)=><button key={i} type="button" aria-pressed={i===hour}
        data-count={bin.total} data-peak={i===peak} tabIndex={i===(hour??Math.max(0,peak))?0:-1}
        title={two(i)+':00 · '+bin.total+' 次'} aria-label={i+' 时，'+bin.total+' 次作答'}
        onKeyDown={e=>{
          if(!['ArrowLeft','ArrowRight'].includes(e.key))return
          e.preventDefault()
          e.stopPropagation()
          const index=(i+(e.key==='ArrowRight'?1:23))%24
          e.currentTarget.parentElement.children[index].focus()
          setHour(index)
        }}
        onClick={()=>setHour(i===hour?null:i)}>
        <i style={{height:bin.total?Math.max(5,bin.total/max*100)+'%':'2px',opacity:bin.total?1:.35}}/>
      </button>)}
    </div>
    <div className="hm-ticks">{['00','06','12','18','24'].map(t=><span key={t}>{t}</span>)}</div>
    <Breakdown title="作答来源" type="source" items={[['Main',active.desktop,'primary'],['DSH',active.plugin,'neutral']]}/>
    <Breakdown title="判分分布" type="grade" items={[
      ['判为正确',active.correct,'primary'],['其他判定',active.total-active.correct-active.ungraded,'secondary'],
      ['未判分',active.ungraded,'neutral'],
    ]}/>
  </>
}

export function Details({days,cursor,pick,hour,setHour,today,peak,high,preview,terrain}){
  const day=days.get(cursor)??blankDay()
  return <section className="hm-details" data-date={terrain?cursor:undefined} data-preview={preview} aria-label={preview?'预览日期':'选中日期'}>
    <div className="hm-date">
      <strong>{dateLabel(cursor)}</strong>
      {preview&&<span className="hm-preview-label">预览</span>}
      <button type="button" aria-label="前一天" disabled={cursor==='2000-01-01'} onClick={()=>pick(offsetDay(cursor,-1))}><ChevronLeft size={16}/></button>
      <button type="button" aria-label="后一天" disabled={cursor>=today} onClick={()=>pick(offsetDay(cursor,1))}><ChevronRight size={16}/></button>
    </div>
    <div className="hm-count" aria-live={preview?'off':'polite'} aria-atomic="true">
      <b data-testid="heatmap-day-total">{fmt(day.total)}</b>次作答
    </div>
    {peak?<button type="button" className="hm-peak" aria-label={'峰值日 '+forDate(peak)+'，'+fmt(high)+' 次'} onClick={()=>pick(peak)}>
      {cursor===peak?'当期峰值':'峰值日 · '+forDate(peak)+' · '+fmt(high)+' 次'}</button>:
      <div className="hm-empty">该时段暂无作答</div>}
    <HourChart day={day} hour={hour} setHour={setHour}/>
  </section>
}
