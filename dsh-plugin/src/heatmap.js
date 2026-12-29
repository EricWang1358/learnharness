// Civil dates come from the local host. UTC here is just calendar arithmetic:
// it keeps the cursor on a calendar day across DST and browser time zones.
export const two=n=>String(n).padStart(2,'0')
export const isoDate=(year,month,day)=>new Date(Date.UTC(year,month-1,day)).toISOString().slice(0,10)
export const parts=day=>day.split('-').map(Number)
export const weekday=day=>(new Date(day+'T00:00:00Z').getUTCDay()+6)%7
export const offsetDay=(day,n)=>{
  const [y,m,d]=parts(day)
  return isoDate(y,m,d+n)
}
export const monthDays=(year,month)=>new Date(Date.UTC(year,month,0)).getUTCDate()
export function offsetMonth(day,n){
  const [y,m,d]=parts(day)
  return isoDate(y,m+n,Math.min(d,monthDays(y,m+n)))
}
export const daysOf=(y,m)=>Array.from({length:monthDays(y,m)},(_,i)=>isoDate(y,m,i+1))
export const totals=()=>({total:0,desktop:0,plugin:0,correct:0,ungraded:0})
export const blankDay=()=>({...totals(),hours:Array.from({length:24},totals)})

export function byDay(hours,source){
  const days=new Map()
  for(const row of hours){
    if(source!=='all' && source!==row.channel)continue
    const day=days.get(row.day)??blankDay()
    for(const bin of [day,day.hours[row.hour]]){
      bin.total+=row.total
      bin[row.channel]+=row.total
      bin.correct+=row.correct
      bin.ungraded+=row.ungraded
    }
    days.set(row.day,day)
  }
  return days
}
export function summarize(days,prefix){
  let total=0,active=0,high=0,peak=''
  for(const [day,row] of days){
    if(!day.startsWith(prefix))continue
    total+=row.total
    active++
    if(row.total>high || (row.total===high && day>peak)){
      peak=day
      high=row.total
    }
  }
  return {total,active,peak,high}
}
export function initialDay(days,today){
  // Open on a real month even after a break. The Today control always
  // returns to the host's actual date, including on an empty calendar.
  const last=[...days.keys()].sort().at(-1)
  return last?summarize(days,last.slice(0,7)).peak:today
}
export const level=(count,max)=>count?Math.ceil(5*Math.sqrt(count/max)):0
