import {LONG_IMAGE_LIMITS,planLongImage} from './long-image.js'

const formats=['image/png','image/jpeg','image/webp','image/gif']

// DSH publishes its intake budget on the retained session, not on the
// session-list entry. Keep the browser's own working set bounded too.
export function imageLimits(session) {
  const host=session.projections?.faceOf?.('imageLimits')?.getSnapshot()
  const limits={...LONG_IMAGE_LIMITS,mediaTypes:formats}
  for(const key of Object.keys(LONG_IMAGE_LIMITS)){
    const value=host?.[key]
    if(Number.isSafeInteger(value)&&value>0)limits[key]=Math.min(limits[key],value)
  }
  if(Array.isArray(host?.mediaTypes))limits.mediaTypes=formats.filter(type=>host.mediaTypes.includes(type))
  return limits
}

export const imageFiles=items=>items.flatMap(item=>item.parts||[item.file])

export function imageIssue(items,limits) {
  const files=imageFiles(items)
  if(files.length>limits.maxImagesPerMessage)return '每条消息最多可发 '+limits.maxImagesPerMessage+' 张图片，分段也计入张数。'
  if(files.some(file=>!file.size||!limits.mediaTypes.includes(file.type)))return '请选用 DSH 支持的非空图片（PNG、JPEG、WebP 或 GIF）。'
  if(files.some(file=>file.size>limits.maxImageBytes))return '单张图片过大，请缩小图片后再添加。'
  if(files.reduce((sum,file)=>sum+file.size,0)>limits.maxMessageImageBytes)return '图片总大小超出 DSH 限制，请减少图片或分次发送。'
  if(items.some(({width,height})=>width*height>limits.maxImagePixels||Math.max(width,height)>limits.maxImageDimension))
    return '图片尺寸超出 DSH 限制，请缩小图片后再添加。'
  return ''
}

export function splitOptions(item,items,limits) {
  const maxParts=limits.maxImagesPerMessage-imageFiles(items.filter(other=>other!==item)).length
  // The rc.2 vision route can shrink even an admitted image to a
  // 2,000-pixel long edge. Fit each panel before that second resize.
  const options={maxParts,maxPixels:limits.maxImagePixels,maxDimension:Math.min(2000,limits.maxImageDimension),maxBytes:limits.maxImageBytes}
  const count=item.file.type==='image/gif'?0:planLongImage(item.width,item.height,options).length
  return {options,count}
}

// Show this same text in the empty editor. Even an image-only question
// then has a visible turn in the plugin's text-only classroom journal.
export function imageQuestion(items) {
  if(items.length>1)return '请按顺序讲解这些图片。'
  if(items[0]?.parts)return '请从上到下讲解这张长图的 '+items[0].parts.length+' 段内容。'
  return items.length?'请讲解这张图片。':''
}

function readImage(file,signal) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    const abort=()=>reader.abort()
    const fail=()=>reject(Error('图片读取失败，请移除后重新添加。'))
    reader.onload=()=>{
      const prefix='data:'+file.type+';base64,'
      if(!reader.result?.startsWith(prefix)||reader.result.length===prefix.length)return fail()
      resolve(reader.result.slice(prefix.length))
    }
    reader.onerror=fail
    reader.onabort=()=>reject(signal.reason)
    reader.onloadend=()=>signal.removeEventListener('abort',abort)
    signal.addEventListener('abort',abort,{once:true})
    try{reader.readAsDataURL(file)}
    catch{signal.removeEventListener('abort',abort);fail()}
  })
}

// Match ISession.prompt's image upload wire format. Only the dispatching
// call owns encoded bytes. Never feed them to a draft, receipt or text row.
export async function promptImages(items,session,signal) {
  const issue=imageIssue(items,imageLimits(session))
  if(issue)throw Error(issue)
  const parts=[]
  for(const file of imageFiles(items)){
    signal.throwIfAborted()
    const data=await readImage(file,signal)
    signal.throwIfAborted()
    parts.push({type:'image',mediaType:file.type,data,name:file.name})
  }
  return parts
}
