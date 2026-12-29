import assert from 'node:assert/strict'
import test from 'node:test'
import {daysOf} from '../src/heatmap.js'
import {homeView,monthScene} from '../src/heatmap-geometry.js'

const december=daysOf(2026,12)
const activity=new Map([4,36,22,23,3].map((total,i)=>[december[21+i],{total}]))
function bounds({cells,origin,zoom}){
  const xs=[],ys=[]
  for(const tile of cells){
    for(const path of [tile.cap,tile.base].filter(Boolean)){
      for(const [,x,y] of path.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)){
        xs.push(origin[0]+zoom*(tile.x+Number(x)))
        ys.push(origin[1]+zoom*(tile.y+Number(y)))
      }
    }
  }
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]
}

test('the camera fits the selected month and leaves the calendar centred and readable',()=>{
  for(const [width,height] of [[735,486],[332,238]]){
    const frame=monthScene(december,activity,36,homeView.elevation,width,height)(homeView.angle)
    const [left,top,right,bottom]=bounds(frame)
    assert((right-left)/width>.88)
    assert((bottom-top)/height>.88)
    assert(Math.abs(left+right-width)<3)
    assert(Math.abs(top+bottom-height)<1)
    const cells=frame.cells.filter(t=>t.z>0)
    assert.equal(cells.length,5)
    assert(cells.every(t=>t.front&&t.rear&&t.foot&&t.edge&&t.inset))
    const ascending=cells.sort((a,b)=>a.count-b.count)
    assert(ascending.every((t,i)=>!i||t.z>ascending[i-1].z))
    const peak=ascending.at(-1)
    assert.equal(peak.date,december[22])
    assert.notEqual(peak.cap,peak.base)
    // A simple translated copy of the lid would have equal front and back widths.
    const extent=path=>{
      const xs=Array.from(path.matchAll(/[ML](-?[\d.]+)/g),m=>Number(m[1]))
      return Math.max(...xs)-Math.min(...xs)
    }
    assert(extent(peak.cap)>extent(peak.base))
    assert(frame.cells.every((cell,i,list)=>!i||cell.along>=list[i-1].along))
  }
})

test('four to six week grids fit at every quadrant and follow the front edge through rotation',()=>{
  for(const [y,m] of [[2021,2],[2024,2],[2026,11],[2026,8],[2026,12]]){
    const dates=daysOf(y,m)
    const days=new Map([[dates[0],{total:36}],[dates.at(-1),{total:4}]])
    const pose=monthScene(dates,days,36,70,735.5,486.5)
    const x=(frame,day)=>frame.origin[0]+frame.zoom*frame.cells.find(c=>c.date===day).x
    for(let angle=homeView.angle;angle>homeView.angle-360;angle-=15){
      const frame=pose(angle)
      assert.equal(frame.cells.length,dates.length)
      const [l,t,r,b]=bounds(frame)
      assert(l>0&&t>0&&r<735.5&&b<486.5)
      const front=frame.cells.reduce((a,b)=>a.y>b.y?a:b).date
      for(const direction of [-1,1]){
        const next=pose(angle-direction*15)
        assert((x(next,front)-x(frame,front))*direction>0,front+' at '+angle+'°')
      }
    }
  }
})
