'use client'
import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {ChevronDown,ChevronLeft,ChevronRight,LoaderCircle,Moon,RefreshCw,Sun,X} from 'lucide-react'
import {byDay,daysOf,initialDay,offsetMonth,parts,summarize} from '../../dsh-plugin/src/heatmap.js'
import {Calendar,Details,moveDate} from './heatmap-calendar.jsx'
import {Terrain} from './heatmap-terrain.jsx'

const modes=[['month','月历'],['terrain','立体'],['year','年览']]
const sources=[['all','全部'],['desktop','Main'],['plugin','DSH']]
const format=n=>n.toLocaleString('zh-CN')
const first='2000-01-01'
function Tabs({options,value,change,label}){
  return <div className="hm-tabs" role="group" aria-label={label}>
    {options.map(([id,name])=><button key={id} type="button" aria-pressed={value===id} onClick={()=>change(id)}>
      {name}
    </button>)}
  </div>
}

function Activity({data,view,setView}){
  const {today,zone,ignored,hours}=data
  const {mode,source,hour}=view
  const days=useMemo(()=>byDay(hours,source),[hours,source])
  const [initial]=useState(()=>initialDay(days,today))
  const cursor=view.date??initial
  // A preview never commits the selection or discards the pinned hour.
  const [preview,inspect]=useState(null)
  const shown=preview??cursor
  const [y,m]=parts(cursor)
  const year=mode==='year', size=year?12:1
  const prefix=cursor.slice(0,year?4:7)
  const dates=useMemo(()=>daysOf(y,m),[y,m])
  const stats=useMemo(()=>summarize(days,prefix),[days,prefix])
  function pick(day,nextSource=source){
    inspect(null)
    setView({...view,date:day>today?today:day<first?first:day,source:nextSource,hour:null})
  }
  function turn(n){
    const target=offsetMonth(cursor,n*size)
    pick(summarize(days,target.slice(0,prefix.length)).peak||target)
  }
  function filter(id){
    const filtered=byDay(hours,id)
    pick(filtered.has(cursor)?cursor:summarize(filtered,prefix).peak||cursor,id)
  }
  const controls={days,dates,cursor,today,high:stats.high,pick,move:e=>moveDate(e,cursor,year,pick)}
  return <>
    {data.unavailable>0&&<div className="hm-notice" role="status">
      {data.unavailable} 个工作区暂时无法读取，合计仅含其余工作区。
    </div>}
    <div className="hm-tools">
      <div className="hm-period">
        <button type="button" aria-label={year?'上一年':'上个月'} disabled={first.startsWith(prefix)} onClick={()=>turn(-1)}><ChevronLeft size={18}/></button>
        <b>{y} 年{!year&&' '+m+' 月'}</b>
        <button type="button" aria-label={year?'下一年':'下个月'} disabled={today.startsWith(prefix)} onClick={()=>turn(1)}><ChevronRight size={18}/></button>
        <button type="button" className="hm-today" onClick={()=>pick(today)}>今天</button>
      </div>
      <Tabs label="视图" options={modes} value={mode} change={next=>{inspect(null);setView({...view,mode:next})}}/>
      <Tabs label="原课堂" options={sources} value={source} change={filter}/>
    </div>
    <div className="hm-layout">
      <div className="hm-stage">
        <div className="hm-summary">
          <div><span>作答总数</span><b data-testid="heatmap-total">{format(stats.total)}</b> 次</div>
          <div><span>学习天数</span><b>{format(stats.active)}</b> 天</div>
          <div title="按有作答的天数计算"><span>学习日均</span><b>{stats.active?format(Math.round(stats.total/stats.active*10)/10):'—'}</b> 次</div>
        </div>
        {mode==='terrain'?<Terrain key={prefix} {...controls} preview={preview} inspect={inspect}/>:<Calendar year={year} {...controls}/>}
        <div className="hm-legend">
          <span>{!stats.total?(hours.length?'所选范围内暂无作答':'交卷并同步后，这里会显示作答记录'):
            mode==='terrain'?<><span className="hm-mouse-help">拖动旋转 · 点击固定日期</span><span className="hm-touch-day">{m}月{Number(shown.slice(-2))}日 · {format(days.get(shown)?.total??0)} 次</span></>:year?'每行一个月，按日期查看':'选择日期查看时段分布'}</span>
          <div>少{[0,1,2,3,4,5].map(i=><i key={i} className={'hm-q'+i}/>)}多</div>
        </div>
      </div>
      <Details {...controls} terrain={mode==='terrain'} cursor={shown} preview={!!preview} hour={preview?null:hour}
        setHour={hour=>setView({...view,date:cursor,hour})} peak={stats.peak}/>
    </div>
    <div className="hm-foot">
      <span>按原课堂时间统计，含未判分，排除跳过和草稿。DSH 含 Web 与桌面插件。</span>
      <span>{zone}</span>
    </div>
    {ignored>0&&<div role="status" className="hm-notice">已略过 {ignored} 条重复、时间异常或无法读取的记录，原数据保留。</div>}
  </>
}

// One request per visible instance. Close, a workspace change or a manual
// retry cancels the old read. A late reply can never replace a newer result.
function Book({load,view,setView,bookRef,height}){
  const reader=useRef(load)
  useLayoutEffect(()=>{reader.current=load},[load])
  const [status,setStatus]=useState('loading')
  const [data,setData]=useState(null)
  const refresh=useRef(null)
  useEffect(()=>{
    const doc=bookRef.current.ownerDocument, win=doc.defaultView
    let active
    async function read(force=false){
      if(active && !force)return
      active?.abort()
      const controller=new AbortController()
      active=controller
      setStatus('loading')
      // Some hosts do not settle an aborted RPC. Release the refresh
      // control at the deadline even if the transport never replies.
      const deadline=win.setTimeout(()=>{
        if(active!==controller)return
        active=null
        controller.abort()
        setStatus('error')
      },15000)
      controller.signal.addEventListener('abort',()=>win.clearTimeout(deadline),{once:true})
      try{
        const result=await reader.current(controller.signal)
        controller.signal.throwIfAborted()
        if(!Array.isArray(result?.hours)||!/^\d{4}-\d{2}-\d{2}$/.test(result.today))throw Error()
        if(active===controller){
          setData(result)
          setStatus('ready')
        }
      }catch{
        if(active===controller)setStatus('error')
      }finally{
        win.clearTimeout(deadline)
        if(active===controller)active=null
      }
    }
    refresh.current=()=>read(true)
    const onFocus=()=>{if(!doc.hidden)void read()}
    win.addEventListener('focus',onFocus)
    doc.addEventListener('visibilitychange',onFocus)
    const timer=win.setInterval(onFocus,60000)
    void read()
    return ()=>{
      const pending=active
      active=null
      pending?.abort()
      win.clearInterval(timer)
      win.removeEventListener('focus',onFocus)
      doc.removeEventListener('visibilitychange',onFocus)
    }
  },[bookRef])
  return <div ref={bookRef} className="hm-book" style={!data&&height?{minHeight:height}:undefined}>
    <button type="button" className="hm-refresh" title="刷新作答记录" aria-label="刷新作答记录"
      disabled={status==='loading'} onClick={()=>refresh.current()}>
      {status==='loading'?<LoaderCircle size={16} className="hm-spin"/>:<RefreshCw size={16}/>}
    </button>
    {status==='error'&&<div className="hm-notice" role="alert">
      {data?'刷新失败，显示上次读取的记录。':'暂时无法读取本机作答记录，请检查工作区或课堂连接。'}
      <button type="button" onClick={()=>refresh.current()}>重试</button>
    </div>}
    {data?<Activity data={data} view={view} setView={setView}/>:status==='loading'&&<div className="hm-wait" role="status">正在读取作答记录…</div>}
  </div>
}

export function LearningHeatmap({spaces,current,read,close,theme}){
  const bookRef=useRef(null)
  const [{id,height},choose]=useState({id:current??''})
  // A workspace filter belongs to this chart, never to the lesson. Keep
  // explicitly selected dates, hours and filters across read boundaries.
  const [view,setView]=useState({mode:'month',source:'all',hour:null})
  const [tone,setTone]=useState(theme)
  const space=spaces.length===1?spaces[0]:spaces.find(s=>s.id===id)??null
  const label=space?.name??'全部工作区'
  const key=space?(space.key??space.id):JSON.stringify(spaces.map(s=>s.key??s.id).sort())
  const dark=tone==='dark'
  const switchLabel=dark?'切换浅色':'切换深色'
  return <div className="lhm" data-testid="learning-heatmap" data-mode={tone} lang="zh-CN">
    <div className="hm-head">
      <h2>学习热力图</h2>
      <div className="hm-space" title={spaces.length?label:undefined}>
        {!!spaces.length&&<span aria-hidden={spaces.length>1}>{label}</span>}
        {spaces.length>1&&<>
          <ChevronDown size={14} aria-hidden="true"/>
          <select aria-label="查看工作区" value={space?.id??''}
            onChange={e=>choose({id:e.currentTarget.value,height:bookRef.current?.offsetHeight})}>
            <option value="">全部工作区</option>
            {spaces.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </>}
      </div>
      <button type="button" aria-label={switchLabel} title={switchLabel} onClick={()=>setTone(dark?'light':'dark')}>
        {dark?<Sun size={18}/>:<Moon size={18}/>}
      </button>
      <button type="button" aria-label="关闭学习热力图" title="关闭学习热力图" onClick={close}><X size={19}/></button>
    </div>
    {spaces.length?<Book key={key} bookRef={bookRef} height={height} load={signal=>read(space,signal)} view={view} setView={setView}/>:
      <div className="hm-wait" role="status">请先在课堂中添加工作区</div>}
  </div>
}
