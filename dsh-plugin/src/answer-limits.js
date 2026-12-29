// HTML maxlength and the v1 draft store both measure decoded UTF-16 units.
export const draftTextLimit=65536
export const retestAnswerLimit=32000

// A recovered local edit is untrusted input, just like a renderer RPC.
// Accept exactly the same visible fields on both sides of the bridge.
const text=v=>typeof v==='string' && v.length<=draftTextLimit
export function draftValue(value,card,kind){
  if(!value)return
  const {text:response,thinking,picks,dontKnow,confidence,followup}=value
  if(text(response)&&text(thinking)&&text(followup)&&typeof dontKnow==='boolean' &&
    !(card.options.length?response:thinking) && (kind!=='desktop'||!followup) &&
    (card.confidence||confidence===50) &&
    [0,30,50,70,90,100].includes(confidence) &&
    Array.isArray(picks) && picks.length<=card.options.length && (card.multi||picks.length<=1) &&
    picks.every(n=>Number.isSafeInteger(n)&&n>=0&&n<card.options.length) &&
    new Set(picks).size===picks.length && (!dontKnow || (card.canSkip&&!picks.length)))
    return {text:response,thinking,picks,dontKnow,confidence,followup}
}
