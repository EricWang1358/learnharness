import React,{useLayoutEffect,useRef,useState} from 'react'
import {ImagePlus,X} from 'lucide-react'
import {splitLongImage} from './long-image.js'
import {imageFiles,imageIssue,imageLimits,splitOptions} from './lesson-images.js'

// Native DSH also listens at document level and may upload an unclaimed
// file to its own composer. Handle local controls first, then stop any
// remaining file transfers at the classroom window boundary.
export function containImageIntake(container){
  function contain(e){
    const transfer=e.clipboardData||e.dataTransfer
    if(!transfer?.types?.includes('Files')&&!transfer?.files?.length)return
    e.stopPropagation()
    if(e.type==='dragover'&&!e.defaultPrevented)transfer.dropEffect='none'
    if(e.type!=='paste')e.preventDefault()
  }
  for(const type of ['paste','dragenter','dragover','dragleave','drop'])container.addEventListener(type,contain)
}

// Study is keyed by the retained lesson. Keep File objects here across
// tab changes, but never in the persisted text draft or a different lesson.
export function useLessonImages(session) {
  const [draft,setDraft]=useState({items:[]})
  const ids=useRef(0)
  const limits=imageLimits(session)
  function add(files){
    const additions=Array.from(files,file=>({id:++ids.current,file}))
    setDraft(old=>{
      const items=[...old.items,...additions]
      const error=imageIssue(items,limits)
      return error?{...old,error}:{items}
    })
  }
  function remove(item,error){
    setDraft(old=>({items:old.items.filter(i=>i!==item),error}))
  }
  function replace(item,image){
    setDraft(old=>({...old,items:old.items.map(i=>i===item?image:i)}))
  }
  function loaded(item,img){
    if(item.width)return
    const image={...item,width:img.naturalWidth,height:img.naturalHeight}
    const error=imageIssue([image],limits)
    if(error||!image.width||!image.height)remove(item,error||'图片无法预览，请更换图片。')
    else replace(item,image)
  }
  return {...draft,limits,add,loaded,replace,remove,
    pending:draft.items.some(item=>!item.width),
    clear:sent=>setDraft(old=>old.items===sent?{items:[]}:old),
    dismiss:()=>setDraft(old=>({items:old.items})),
  }
}

export function ImagePicker({images,disabled}) {
  return <label className="image-picker" title="添加图片，也可以粘贴截图">
    <ImagePlus/>图片
    <input aria-label="添加图片" type="file" multiple accept={images.limits.mediaTypes.join(',')} disabled={disabled}
      onChange={e=>{
        if(!disabled&&e.currentTarget.files?.length)images.add(e.currentTarget.files)
        e.currentTarget.value=''
      }}/>
  </label>
}

function LocalImage({file,alt,...props}) {
  const image=useRef(null)
  useLayoutEffect(()=>{
    const url=URL.createObjectURL(file)
    image.current.src=url
    return ()=>URL.revokeObjectURL(url)
  },[file])
  return <img ref={image} alt={alt} {...props}/>
}

function ImagePreview({item,images,close}) {
  const dialog=useRef(null)
  const work=useRef(null)
  const [parts,setParts]=useState(item.parts)
  const [error,setError]=useState('')
  const [loading,setLoading]=useState(false)
  const [fullSize,setFullSize]=useState(false)
  const pages=useRef(null)
  const position=useRef(0)
  const {count,options}=splitOptions(item,images.items,images.limits)
  useLayoutEffect(()=>{
    const node=dialog.current
    node.showModal()
    return ()=>{work.current?.abort();node.close()}
  },[])
  function zoom(){
    const el=pages.current
    if(!el)return
    position.current=el.scrollTop/Math.max(1,el.scrollHeight-el.clientHeight)
    setFullSize(!fullSize)
  }
  useLayoutEffect(()=>{
    const el=pages.current
    if(el)el.scrollTop=position.current*(el.scrollHeight-el.clientHeight)
  },[fullSize])
  function original(){
    work.current?.abort()
    setLoading(false)
    setError('')
    setParts(undefined)
  }
  async function split(){
    if(loading||parts)return
    const controller=new AbortController()
    work.current=controller
    const {signal}=controller
    setLoading(true)
    setError('')
    try{
      const files=item.parts||await splitLongImage(item.file,{...options,signal})
      if(signal.aborted)return
      const issue=imageIssue(images.items.map(i=>i===item?{...item,parts:files}:i),images.limits)
      if(issue)setError(issue)
      else setParts(files)
    }catch{
      if(!signal.aborted)setError('未能分段，原图已保留。请使用原图或换一张截图。')
    }finally{
      if(!signal.aborted)setLoading(false)
    }
  }
  function apply(){
    if(loading)return
    if(item.parts!==parts)images.replace(item,{...item,parts})
    close()
  }
  return <dialog className="lesson-image-preview" aria-label="图片预览" ref={dialog}
    onCancel={e=>{e.preventDefault();e.stopPropagation();close()}} onKeyDown={e=>e.stopPropagation()}>
    <div className="image-bar"><strong>{item.file.name||'图片预览'}</strong>
      <small>{item.width} × {item.height}</small>
      <button type="button" className="image-size" disabled={loading} onClick={zoom}>
        {fullSize?'适应宽度':'原始尺寸'}
      </button>
      <button type="button" aria-label="关闭图片预览" onClick={close}><X/></button>
    </div>
    {count>1&&<div className="image-options" role="group" aria-label="长图发送方式">
      <button type="button" aria-pressed={!parts&&!loading} onClick={original}>原图</button>
      <button type="button" aria-pressed={!!parts||loading} onClick={split}>分为 {item.parts?.length||count} 段</button>
      <small>上下相邻处略有重叠，方便读完跨段的文字。</small>
    </div>}
    {error&&<p role="alert">{error}</p>}
    {loading?<div className="image-pages" role="status">正在本地分段…</div>:
      <div className="image-pages" ref={pages} data-full-size={fullSize||undefined} key={parts?'parts':'original'} tabIndex={0} aria-label="滚动查看图片">
        {(parts||[item.file]).map((file,index)=><div key={index}>
          {parts&&<small>第 {index+1} / {parts.length} 段</small>}
          <LocalImage file={file} alt={file.name||'图片'}/>
        </div>)}
      </div>}
    <div className="image-bar">
      <small>确认后再点发送，图片才会交给 DSH。</small>
      <button type="button" onClick={close}>取消</button>
      <button type="button" className="primary" disabled={loading} onClick={apply}>{parts?'确认分段':count?'使用原图':'完成'}</button>
    </div>
  </dialog>
}

export function ImageTray({images,disabled}) {
  const [selected,select]=useState(null)
  const {items,error,limits}=images
  const preview=items.find(item=>item.id===selected)
  return <>
    {error&&<div className="image-error" role="alert">{error}
      <button type="button" aria-label="关闭图片提示" onClick={images.dismiss}><X/></button>
    </div>}
    {items.length>0&&<div className="lesson-images" aria-label="待发送图片">
      {items.map(item=>{
        const canSplit=splitOptions(item,items,limits).count>1
        const label=!item.width?'读取中…':item.parts?'已分 '+item.parts.length+' 段':canSplit?'长图 · 可分段':'查看原图'
        return <div className="image-thumb" key={item.id}>
          <button type="button" disabled={disabled||!item.width} onClick={()=>select(item.id)}
            title={item.file.name} aria-label={'预览 '+item.file.name+' · '+label}>
            <LocalImage file={item.file} alt="" onLoad={e=>images.loaded(item,e.currentTarget)}
              onError={()=>images.remove(item,'图片无法预览，请更换图片。')}/>
            <span>{label}</span>
          </button>
          <button type="button" disabled={disabled} aria-label={'移除 '+item.file.name} onClick={()=>images.remove(item)}><X/></button>
        </div>
      })}
      <small>{imageFiles(items).length} 张 · 仅本课暂存，切课后清空</small>
    </div>}
    {preview&&!disabled&&<ImagePreview item={preview} images={images} close={()=>select(null)}/>}
  </>
}
