// The shipped v3 projector counted a positive grade after a hint as an
// independent pass. Only its native replay can attest which exact fields
// changed. Store no second transcript and never trust client-supplied flags.
const assisted=new WeakSet()
export function bindAssistance(...entries){
  for(const entry of entries)if(entry)assisted.add(entry)
}

// The store still requires a byte-for-byte match of the old payload and
// source hash (including all shared reviews). Its existing ownership proofs
// decide whether a winning review may be retired or an alternate restored.
export function beforeAssistance(snap,variant){
  if(!snap.mastery.some(m=>assisted.has(m)))return
  const priorReview=review=>assisted.has(review)&&review.outcome==='assisted'?
    {...review,outcome:'independent'}:review
  const attempts=variant.attempts.map((item,index)=>{
    const grade=assisted.has(snap.attempts[index])&&item.grade==='assisted'?'correct':item.grade
    const review=priorReview(item.review)
    return grade===item.grade&&review===item.review?item:{...item,grade,...(review&&{review})}
  })
  const mastery=variant.mastery.map((item,index)=>{
    if(!assisted.has(snap.mastery[index])||!item.weak)return item
    const {weak,...prior}=item
    return prior
  })
  const reviews=variant.reviews.map(({id,review})=>({id,review:priorReview(review)}))
  return {...variant,attempts,mastery,reviews}
}
