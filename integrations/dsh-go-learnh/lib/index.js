import { studyPanel } from './panel.js'

export const name = 'dsh-go-learnh'

export function apply(ctx) {
  ctx.inject(['dshGo'], host => {
    host.dshGo.panel('study', studyPanel(host))
  })
}
