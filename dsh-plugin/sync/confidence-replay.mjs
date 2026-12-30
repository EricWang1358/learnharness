import {beforeAssistance} from './assistance-replay.mjs'

// Projection 3 used the first percentage anywhere in a submitted answer.
// A quoted option may precede the actual slider. Keep just those differing
// readings, in memory, tied to the native projector's own output objects.
// Never grant a generic same-revision overwrite to a caller-supplied value.
const previousReadings=new WeakMap()
const explanations=new WeakMap()

export function bindPreviousReading(answer,attempt,evidence,priorFeedback){
  if(priorFeedback!==undefined)
    explanations.set(attempt,{current:attempt.feedback,prior:priorFeedback})
  if(!answer.startsWith('【作答 #'))return
  const first=Number(/把握度：(\d+)%/u.exec(answer)?.[1])
  const prior=first>=0 && first<=100?first:undefined
  if(prior===attempt.confidence)return
  previousReadings.set(attempt,prior)
  if(evidence)previousReadings.set(evidence,prior)
}

// The two published v3 formats predate either the explanation fix alone
// or both fixes. Never mix historical fields from different versions.
export function* previousProjections(snap){
  const legacy=beforeAssistance(snap,snap)
  if(legacy)yield legacy
  for(const variant of earlierReadings(snap))yield legacy?beforeAssistance(snap,variant):variant
}

function* earlierReadings(snap){
  if(snap.attempts.some(hasExplanation))
    yield {...snap,attempts:snap.attempts.map(restoreFeedback)}
  if(snap.attempts.some(hasReading)||snap.mastery.some(hasReading))
    yield {...snap,attempts:snap.attempts.map(restore),mastery:snap.mastery.map(restore)}
}

const hasExplanation=q=>explanations.has(q)&&explanations.get(q).current===q.feedback
const restoreFeedback=q=>hasExplanation(q)?{...q,feedback:explanations.get(q).prior}:q
const hasReading=entry=>previousReadings.has(entry)
function restore(entry){
  const previous=restoreFeedback(entry)
  if(!hasReading(entry))return previous
  // Reproduce the exact old field order even for an answer with no
  // confidence field that later passed a retry.
  const {review,...base}=previous
  return {...base,confidence:previousReadings.get(entry),...(review && {review})}
}
