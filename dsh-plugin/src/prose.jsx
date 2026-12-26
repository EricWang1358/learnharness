import React, {memo} from 'react'
import katex from 'katex'
import {Marked} from 'marked'

// Consume Markdown tokens as data. Never insert model HTML, run code or pull remote images.
const math = {
  name: 'lessonmath', level: 'inline',
  start(src) { return src.search(/\$|\\[([]/u) },
  tokenizer(src) {
    const m = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|\$(?!\s)([^$\n]*?\S)\$)/u.exec(src)
    if (m) return {type:'lessonmath',raw:m[0],text:m[1]||m[2]||m[3]||m[4],display:!!(m[1]||m[2])}
  },
}
const markdown = new Marked({gfm:true,extensions:[math]})
function Formula({token}) {
  if (token.text.length > 2500) return <code>{token.text}</code>
  try {
    const mathml = katex.renderToString(token.text, {displayMode:token.display,output:'mathml',
      throwOnError:true,trust:false,strict:'ignore',maxSize:16,maxExpand:800})
    return <span className={token.display?'equation':'formula'} dangerouslySetInnerHTML={{__html:mathml}}/>
  } catch {return <code>{token.text}</code>}
}

function nodes(tokens,level=0,passive=false) {
  return tokens?.map((t,i)=>{
    const sub = item=>item.tokens?.length && level < 18 ? nodes(item.tokens,level+1,passive) : item.text
    switch(t.type) {
      case 'space':return null
      case 'hr':return <hr key={i}/>
      case 'br':return <br key={i}/>
      case 'heading':return <h3 key={i}>{sub(t)}</h3>
      case 'paragraph':return <p key={i}>{sub(t)}</p>
      case 'list': {
        const List=t.ordered?'ol':'ul'
        return <List key={i} start={t.start||undefined}>{t.items.map((item,n)=><li key={n}>{sub(item)}</li>)}</List>
      }
      case 'blockquote':return <blockquote key={i}>{sub(t)}</blockquote>
      case 'strong':return <strong key={i}>{sub(t)}</strong>
      case 'em':return <em key={i}>{sub(t)}</em>
      case 'del':return <s key={i}>{sub(t)}</s>
      case 'code':return <pre key={i}><code>{t.text}</code></pre>
      case 'codespan':return <code key={i}>{t.text}</code>
      case 'lessonmath':return <Formula key={i} token={t}/>
      case 'link':return !passive && /^https?:\/\//iu.test(t.href) ? <a key={i} href={t.href} target="_blank" rel="noopener noreferrer">{sub(t)}</a> : <span key={i}>{sub(t)}</span>
      case 'image': return <span key={i}>〔图片{t.text?' · '+t.text:''}，请在 DSH 原会话查看〕</span>
      case 'table':return <div key={i} className="table-scroll"><table>
        <thead><tr>{t.header.map((h,n)=><th key={n}>{sub(h)}</th>)}</tr></thead>
        <tbody>{t.rows.map((r,n)=><tr key={n}>{r.map((c,k)=><td key={k}>{sub(c)}</td>)}</tr>)}</tbody>
      </table></div>
      default:return <React.Fragment key={i}>{sub(t)??t.raw}</React.Fragment>
    }
  })
}
export const Prose=memo(function Prose({text,passive}) {
  if (!text) return null
  try { return <div className="prose">{text.length > 60000 ? text : nodes(markdown.lexer(text),0,passive)}</div> }
  catch { return <div className="prose">{text}</div> }
})
