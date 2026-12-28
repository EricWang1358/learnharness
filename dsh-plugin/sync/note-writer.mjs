import {Worker} from 'node:worker_threads'

// One in-flight group per scan. No worker or database connection survives
// a list request. A host that cannot start a worker can still use the same
// bounded local transactions. Never replay an uncertain write after a crash.
export async function noteWriter(root,base,read,items){
  const local={write:directories=>read(root,book=>book.publishNoteBatch(directories)),close(){}}
  if(items.length<=8 && items.reduce((sum,item)=>sum+item.bytes,0)<512*1024)return local
  let worker,pending,stopped=false
  function stop(){
    stopped=true
    pending?.reject(Error('课程文件扫描中断。'))
    pending=undefined
  }
  function receive(){
    return new Promise((resolve,reject)=>{pending={resolve,reject}})
  }
  try{
    worker=new Worker(new URL('./note-worker.mjs',import.meta.url),{
      workerData:{task:'learnharness-notebooks',root,base},
    })
    worker.on('exit',stop)
    worker.on('error',stop)
    worker.on('message',value=>{
      pending?.resolve(value)
      pending=undefined
    })
    if(!(await receive()).ready)throw Error()
  }catch{
    await worker?.terminate()
    return local
  }
  return {
    async write(directories){
      if(stopped)throw Error('课程文件扫描中断。')
      worker.postMessage(directories)
      const response=await receive()
      if(response.results)return response.results
      throw Object.assign(Error('本机课程库暂不可用。'),response)
    },
    close:()=>worker.terminate(),
  }
}
