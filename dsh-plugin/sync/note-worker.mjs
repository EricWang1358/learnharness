import {parentPort,workerData} from 'node:worker_threads'
import {withBook} from './store.mjs'

// Only the local host starts this worker. It owns a single verified root
// and a private database, and returns no Markdown or raw error messages.
if(parentPort && workerData?.task==='learnharness-notebooks'){
  const {root,base}=workerData
  parentPort.on('message',directories=>{
    try{
      const results=withBook(root,book=>book.publishNoteBatch(directories),base)
      parentPort.postMessage({results})
    }catch(error){
      parentPort.postMessage({code:error?.code,errcode:error?.errcode})
    }
  })
  parentPort.postMessage({ready:true})
}
