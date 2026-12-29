import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {parseHTML} from 'linkedom'

const source=name=>readFileSync(new URL('../src/'+name,import.meta.url),'utf8')
const launcher=source('launcher.jsx').split('const styles = `')[1].split('`')[0]
// LinkeDOM cannot parse @container. Keep the nested rules out of the
// top-level palette and form controls we inspect.
const css=(source('studio.css')+'\n'+launcher).replace(/@container[^{]+/g,'@media screen')
const rules=parseHTML('<style>'+css+'</style>').document.querySelector('style').sheet.cssRules
const colors=selector=>{
  const {style}=rules.find(rule=>rule.selectorText===selector)
  return Object.fromEntries(Array.from(style).map(key=>[key,style.getPropertyValue(key)]))
}
const library=colors('.library')

test('the classroom owns every paint token read by the embedded course launcher',()=>{
  // Custom properties survive :host { all:initial }. A light DSH host can
  // otherwise put white surfaces behind the independent dark classroom.
  const paint=new Set(Array.from(launcher.matchAll(/var\((--dsw-(?:alias-[\w-]+|focus-ring-color))/g),m=>m[1]))
  assert.ok(paint.has('--dsw-alias-bg-layer-1'))
  for(const key of paint){
    assert.ok(library[key],key+' would inherit the host theme')
    assert.doesNotMatch(library[key],/var\(--dsw-/)
  }
})

test('disabled course forms and placeholder text do not fade through parent opacity',()=>{
  for(const {selectorText:selector,style} of rules){
    if(!selector||!style.opacity)continue
    if(selector.includes('::placeholder')||
      (selector.includes(':disabled')&&/\.lh-classroom|button|select|textarea|input|fieldset/.test(selector))){
      assert.equal(Number(style.opacity),1,selector)
    }
  }
  assert.equal(colors('.lh-classroom input[type=text]::placeholder').opacity,'1')
  assert.match(colors('.lh-classroom fieldset:disabled .lh-segment').color,/--dsw-alias-label-secondary/)
})

function luminance(hex){
  assert.match(hex,/^#(?:[\da-f]{3}|[\da-f]{6})$/i)
  const rgb=hex.length===4?hex.slice(1).split('').map(x=>x+x):hex.slice(1).match(/../g)
  return rgb.reduce((sum,channel,i)=>{
    const s=parseInt(channel,16)/255
    return sum+[.2126,.7152,.0722][i]*(s<=.04045?s/12.92:((s+.055)/1.055)**2.4)
  },0)
}

for(const tone of ['light','dark']){
  test(tone+' classroom labels remain readable on normal, selected, hover and disabled surfaces',()=>{
    const palette={...colors('[data-tone]'),...(tone==='dark'?colors('[data-tone=dark]'):{})}
    const resolve=key=>palette[library['--dsw-alias-'+key].match(/^var\((--[\w-]+)\)$/)[1]]
    const contrast=(fg,bg)=>{
      const [a,b]=[fg,bg].map(luminance).sort((a,b)=>a-b)
      assert.ok((b+.05)/(a+.05)>=4.5,fg+' on '+bg)
    }
    for(const background of ['bg-base','bg-layer-1','interactive-bg-hover','interactive-bg-active']){
      for(const foreground of ['label-primary','label-secondary','label-tertiary']){
        contrast(resolve(foreground),resolve(background))
      }
    }
    contrast(resolve('bg-base'),resolve('button-primary-fill'))
    contrast(resolve('state-error-primary'),resolve('bg-base'))
    contrast(palette['--sub'],palette['--accent'])
    contrast(palette['--ds-muted'],palette['--card'])
  })
}
