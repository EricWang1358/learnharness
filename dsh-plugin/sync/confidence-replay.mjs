// Projection 3 used the first percentage anywhere in a submitted answer.
// A quoted option may precede the actual slider. Keep just those differing
// readings, in memory, tied to the native projector's own output objects.
// Never grant a generic same-revision overwrite to a caller-supplied value.
const previousReadings=new WeakMap()

export function bindPreviousReading(answer,attempt,evidence){
  if(!answer.startsWith('【作答 #'))return
  const first=Number(/把握度：(\d+)%/u.exec(answer)?.[1])
  const prior=first>=0 && first<=100?first:undefined
  if(prior===attempt.confidence)return
  previousReadings.set(attempt,prior)
  if(evidence)previousReadings.set(evidence,prior)
}

export function previousConfidenceProjection(snap){
  if(!snap.attempts.some(hasReading) && !snap.mastery.some(hasReading))return
  return {...snap,attempts:snap.attempts.map(restore),mastery:snap.mastery.map(restore)}
}

const hasReading=entry=>previousReadings.has(entry)
function restore(entry){
  if(!hasReading(entry))return entry
  // Reproduce the exact old field order even for an answer with no
  // confidence field that later passed a retry.
  const {review,...base}=entry
  return {...base,confidence:previousReadings.get(entry),...(review && {review})}
}
