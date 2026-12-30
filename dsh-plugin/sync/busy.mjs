import {setTimeout as sleep} from 'node:timers/promises'

// SQLITE_BUSY and SQLITE_LOCKED, including their extended result codes.
// An I/O failure or an uncertain result must never trigger another write.
export const locked=error=>error?.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255)

// Only for an atomic transaction or a replayable operation. The callback must
// reopen the book and revalidate ownership on each attempt. No handle, lock,
// native teacher request or in-progress draft command is held across sleeps.
export async function retryBusy(attempt,{signal,timeout=2800,maxDelay=180}={}){
  const end=performance.now()+timeout
  let delay=12
  for(;;){
    signal?.throwIfAborted()
    try{return await attempt()}
    catch(error){
      const left=end-performance.now()
      if(!locked(error)||left<=0)throw error
      await sleep(Math.min(left,delay),undefined,{signal})
      delay=Math.min(maxDelay,delay*2)
    }
  }
}
