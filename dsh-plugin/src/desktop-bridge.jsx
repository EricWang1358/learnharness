// Adapter for the desktop presentation components. The popup has no Next.js
// runtime, Tailwind reset or portal provider. Its shadow root supplies the CSS.
import React from 'react'
export {confidenceStops as CONFIDENCE_STOPS} from './lesson.js'

// DSH has no LearnHarness appearance provider. The shared question rows
// already ship accessible static checkmarks for this case.
export const useUiEffect = () => false
export const spawnRipple = () => {}
export const AnimatedCheck = () => null

export function cn(...classes) {
  return classes.filter(Boolean).join(' ')
}
export function Hint({children, description}) {
  return <span title={description}>{children}</span>
}
