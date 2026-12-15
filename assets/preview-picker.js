(()=>{
  const key='__relayInspect_OWNERSHIP__'
  if(window[key])return false
  const state=window[key]={result:null}
  const overlay=document.createElement('div')
  overlay.setAttribute('aria-hidden','true')
  overlay.style.cssText='position:fixed;z-index:2147483647;box-sizing:border-box;pointer-events:none;border:2px solid Highlight;outline:1px solid Canvas'
  document.documentElement.append(overlay)
  const listeners=new AbortController()
  const on=(event,handler)=>window.addEventListener(event,handler,{signal:listeners.signal,capture:true})
  const clean=s=>String(s||'').replace(/[\r\n\t]+/g,' ').slice(0,140)
  const simple=s=>/^[\p{L}\d_:-]{1,60}$/u.test(s)
  function describe(el) {
    const tag=el.localName
    const id=simple(el.id)?el.id:''
    const classes=Array.from(el.classList).filter(simple).slice(0,8)
    const label=el.closest('input,select,textarea,option,[contenteditable]')||el.childElementCount>2?'':clean(el.textContent.trim())
    const parts=[]
    for(let cur=el;cur&&parts.length<6;cur=cur.parentElement){
      if(simple(cur.id)) {parts.unshift('#'+CSS.escape(cur.id));break}
      let part=cur.localName
      const siblings=Array.from(cur.parentElement?.children||[]).filter(e=>e.localName===cur.localName)
      if(siblings.length>1)part+=':nth-of-type('+(siblings.indexOf(cur)+1)+')'
      parts.unshift(part)
    }
    const selector=parts.join(' > ')
    const computed=getComputedStyle(el)
    const styles={}
    for(const name of ['display','color','background-color','font-size','font-weight','line-height','padding','margin','gap','border-radius','width','height']) {
      const v=computed.getPropertyValue(name)
      if(v&&!v.includes('url('))styles[name]=clean(v)
    }
    const matched=[]
    let remaining=3000
    function walk(rules,file) {
      for(const rule of rules) {
        if(--remaining<0)return
        if(rule.selectorText&&rule.selectorText.length<=160&&el.matches(rule.selectorText)) {
          matched.push({file,selector:rule.selectorText})
          if(matched.length>12)matched.shift()
        } else if(rule.cssRules&&(!(rule instanceof CSSMediaRule)||matchMedia(rule.conditionText).matches))walk(rule.cssRules,file)
      }
    }
    for(const sheet of document.styleSheets) {
      try {
        const source=new URL(sheet.href||location.href)
        if(source.origin===location.origin&&!sheet.disabled)walk(sheet.cssRules,source.pathname.split('/').pop()||'index.html')
      } catch {}
    }
    return {tag,id,classes,selector,label,styles,matched}
  }
  function finish(value) {
    listeners.abort()
    overlay.remove()
    state.result=value
  }
  state.abort=()=>finish({cancel:true})
  on('pointermove',e=>{
    if(!(e.target instanceof Element))return
    const {left,top,width,height}=e.target.getBoundingClientRect()
    Object.assign(overlay.style,{left:left+'px',top:top+'px',width:width+'px',height:height+'px'})
  })
  on('keydown',e=>{if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();state.abort()}})
  for(const type of ['pointerdown','pointerup','mousedown','mouseup','click'])on(type,e=>{
    if(!e.isTrusted||e.button!==0)return
    e.stopImmediatePropagation()
    e.preventDefault()
    if(type==='click'&&e.target instanceof Element){
      try{finish(describe(e.target))}catch{finish({cancel:true})}
    }
  })
  return true
})()
