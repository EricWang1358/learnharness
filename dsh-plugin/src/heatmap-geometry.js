import {weekday} from './heatmap.js'

const rad=Math.PI/180
const pitch=104
const focal=1570
const round=v=>Math.round(v*100)/100
const pair=p=>round(p.x)+' '+round(p.y)
const loop=points=>'M'+points.map(pair).join('L')+'Z'
export const homeView={angle:-8,elevation:70}

// The rectangular grid lives in the XY plane. Its four rounded corners are
// sampled in world space so the cap, base and walls share exactly the same rim.
function perimeter(w,h,r){
  const points=[]
  for(let i=0;i<4;i++){
    const cx=(i===0||i===3?1:-1)*(w-r), cy=(i<2?1:-1)*(h-r)
    for(let j=0;j<=5;j++){
      const a=(i+j/5)*Math.PI/2
      points.push([cx+r*Math.cos(a),cy+r*Math.sin(a)])
    }
  }
  return points
}

// A wall's outward normal controls both visibility and its reflected strip
// of light. The far walls are visible through the cap at reduced intensity.
function walls(top,base){
  let front='',rear='',highlights='',foot='',edge=''
  for(let i=0;i<top.length;i++){
    const j=(i+1)%top.length,a=top[i],b=top[j],c=base[j],d=base[i]
    const dx=b.x-a.x,dy=b.y-a.y
    const face=loop([a,b,c,d])
    if(dx*(d.y-a.y)-dy*(d.x-a.x)>0){rear+=face;continue}
    front+=face
    // A narrow internal reflection follows the visible contour only.
    // The rear edge must never be drawn over a date through the glass.
    const inner=(p,q)=>({x:p.x+(q.x-p.x)*.17,y:p.y+(q.y-p.y)*.17})
    foot+=loop([inner(d,a),inner(c,b),c,d])
    edge+='M'+pair(c)+'L'+pair(d)
    // A narrow highlight is reflected by the rounded corners on either side.
    const norm=Math.hypot(dx,dy)
    const light=Math.abs(dy*.92+dx*.39)/norm
    if(light>.87)highlights+=face
  }
  return {front,rear,highlights,foot,edge}
}

// Looking along the rows makes the width of the visible silhouette switch
// abruptly between opposite corners. Establish a common optical axis and
// minimum field of view there, so fitting cannot reverse a horizontal drag.
function camera(tiles,rim,tilt,eye,width,height){
  const margin=Math.min(7,width*.013)
  function bounds(angle){
    const c=Math.cos(angle*rad),s=Math.sin(angle*rad)
    let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity
    for(const {x,y,z} of tiles){
      for(const [dx,dy] of rim){
        const u=(x+dx)*c-(y+dy)*s, v=(x+dx)*s+(y+dy)*c
        const low=focal/(focal-v*eye), high=focal/(focal-v*eye-z*tilt)
        left=Math.min(left,u*low,u*high)
        right=Math.max(right,u*low,u*high)
        top=Math.min(top,(v*tilt-z*eye)*high)
        bottom=Math.max(bottom,v*tilt*low)
      }
    }
    return {left,right,top,bottom}
  }
  const a=homeView.angle,home=bounds(a)
  const pivot=Math.max(-8,Math.min(8,(home.left+home.right)/2))
  const fit=box=>Math.min((width-2*margin)/(2*Math.max(box.right-pivot,pivot-box.left)),
    (height-2*margin)/(box.bottom-box.top))
  const limit=Math.min(fit(home),fit(bounds(-a)),fit(bounds(180+a)),fit(bounds(180-a)))
  return angle=>{
    const frame=angle===a?home:bounds(angle)
    const zoom=Math.min(limit,fit(frame))
    return {zoom,origin:[width/2-pivot*zoom,height/2-(frame.top+frame.bottom)*zoom/2]}
  }
}

export function monthScene(dates,days,high,elevation,width,height){
  const start=weekday(dates[0]),rows=Math.ceil((dates.length+start)/7)
  const tilt=Math.sin(elevation*rad),eye=Math.cos(elevation*rad)
  const rowPitch=Math.max(78,Math.min(116,(7*pitch*height/width-68)/rows/.94))
  const rim=perimeter(46,rowPitch/2-7,10)
  const tiles=dates.map((date,i)=>{
    const col=(i+start)%7,row=Math.floor((i+start)/7)
    const x=(col-3)*pitch,y=(row-(rows-1)/2)*rowPitch
    const count=days.get(date)?.total??0
    const z=count&&high?round(10+45*(count/high)**.7):0
    return {date,x,y,count,z}
  })
  const fit=camera(tiles,rim,tilt,eye,width,height)
  return angle=>{
    const c=Math.cos(angle*rad),s=Math.sin(angle*rad)
    const cells=tiles.map(({date,x,y,count,z})=>{
      const along=x*s+y*c
      function project(dx,dy,h){
        const u=(x+dx)*c-(y+dy)*s,v=along+dx*s+dy*c
        const scale=focal/(focal-v*eye-h*tilt)
        return {x:u*scale,y:(v*tilt-h*eye)*scale,scale}
      }
      const center=project(0,0,z)
      function ring(h,inset=0){
        return rim.map(([dx,dy])=>{
          const p=project(dx*(1-inset/46),dy*(1-inset/(rowPitch/2-7)),h)
          return {x:p.x-center.x,y:p.y-center.y}
        })
      }
      const cap=ring(z)
      const cell={date,count,z,along,x:center.x,y:center.y,scale:center.scale,cap:loop(cap)}
      if(!z)return cell
      const base=ring(0)
      return {...cell,base:loop(base),inset:loop(ring(z,3)),...walls(cap,base)}
    }).sort((a,b)=>a.along-b.along)
    return {cells,...fit(angle),rowPitch}
  }
}
