import {courseFromText,messages,project} from './lesson.js'
import {messageFor} from './lesson-flow.js'
import {draftCard} from './draft.js'
import {sameRows} from './message-rows.js'

// A native turn can end without ever committing a visible row. Only a
// boundary after dispatch (or after the stored user row) ends this wait.
export function endedSince(entries,before){
  for(let i=entries.length-1;i>=0;i--){
    const event=entries[i].event
    if(event?.seq===before)return false
    if(event?.type==='turn/end')return true
  }
  return false
}

export function lessonAction(text){
  if(text===messageFor({thought:'',next:true}))return {advance:true}
  const supplement=/^【补充批改 #(\d+)】/u.exec(text)
  if(supplement)return {id:Number(supplement[1])}
  // An imported retest can be the very first turn of a blank lesson.
  if(/^【复测 #\d+】/u.test(text) || /^【跨端复测 #[a-f0-9]{64}】/u.test(courseFromText(text)?.topic??text))
    return {retest:true}
  return null
}

export function awaitingLessonAction(entries,rows,receipt,failure){
  const tail=rows.at(-1)
  // The previous failed turn can remain visible while its retry is queued.
  if(receipt && (!failure || failure===receipt.failure) &&
    (tail===receipt.tail || (tail && receipt.tail && sameRows([tail],[receipt.tail]))) &&
    !endedSince(entries,receipt.before))return receipt
  if(failure)return null
  let i=rows.length-1
  while(rows[i]?.continues && !rows[i].interrupted)i--
  const user=rows[i]
  if(user?.who!=='user' || endedSince(entries,user.id))return null
  return lessonAction(user.text)
}

// The host can accept while the old window is unmounting, or after the
// next question has already opened. A matching committed answer retires
// only its own revision, without replacing the next card's receipt.
export function confirmAnswer(receipts,key,receipt,history,rows){
  const {slot,ticket,text,card,id,before}=receipt
  if(history.hasMore)return
  const latest=messages(history.entries).rows
  if(!sameRows(rows,latest)){
    const q=project(latest).questions.find(q=>q.id===id)
    if(!q || draftCard(q)!==card)return
    if(q.answer){
      if(q.answer===text)slot.finish(ticket,'answer')
      return
    }
  }
  if(!receipts.get(key) && !endedSince(history.entries,before))
    receipts.accept(key,{...receipt,preserveDraft:!slot.unchanged(ticket)})
}
