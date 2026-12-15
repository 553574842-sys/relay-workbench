import {readdir,readFile,realpath,lstat} from 'node:fs/promises'
import {relative,join,isAbsolute,basename} from 'node:path'

const skip=new Set(['.git','dist','out','build','vendor','coverage','node_modules','target','venv','__pycache__','tmp','temp'])
const source=/\.(?:html?|s?css|less|styl|[cm]?[jt]sx?|vue|svelte|astro)$/i
const word=/^[\p{L}\d_:-]{1,60}$/u
const clean=(v,n=150)=>typeof v==='string'?v.replace(/[\x00-\x1f]/g,' ').trim().slice(0,n):''
const keys=new Set(['display','color','background-color','font-size','font-weight','line-height','padding','margin','gap','border-radius','width','height'])
export function normalizePick(input) {
  if(!input||typeof input.tag!=='string'||!/^[a-z][\w-]{0,50}$/i.test(input.tag)) throw Error('无法识别元素，请重新点选。')
  const {tag}=input
  const id=typeof input.id==='string'&&word.test(input.id)?input.id:''
  const classes=Array.isArray(input.classes)?input.classes.filter(v=>typeof v==='string'&&word.test(v)).slice(0,8):[]
  const selector=clean(input.selector,320)
  const label=/^(?:input|option|textarea|select|script|style)$/i.test(tag)?'':clean(input.label)
  const styles=Object.fromEntries(Object.entries(input.styles||{}).filter(([k])=>keys.has(k)).map(([k,v])=>[k,clean(v,100)]))
  const matched=Array.isArray(input.matched)?input.matched.slice(0,12).map(r=>({file:basename(clean(r?.file)),selector:clean(r?.selector,160)})).filter(r=>r.selector):[]
  return {tag,id,classes,selector,label,styles,matched}
}
function search(text,file,pick) {
  const {id,tag,classes,matched,label}=pick
  const hits=[]
  const style=/\.(?:s?css|less|styl)$/i.test(file)
  const base=basename(file)
  const lines=text.split(/\r?\n/)
  for(let i=0;i<lines.length;i++){
    const row=lines[i].trim()
    if(!row||row.length>4000)continue
    const rule=matched.find(r=>row.includes(r.selector)&&row.includes('{'))
    const ids=id&&(row.includes('id="'+id+'"')||row.includes("id='"+id+"'"))
    const tagHit=row.includes('<'+tag)
    const classHit=classes.find(name=>row.includes(name))
    const hasText=label&&label.length>1&&row.includes(label)
    const cls=classHit&&/\b(?:class|className)\s*=/.test(row)
    const selector=style&&(id&&row.includes('#'+id)||classes.some(name=>row.includes('.'+name)))
    const score=(rule?rule.file===base?16:7:0)+(ids?18:0)+(cls?8:0)+(selector?4:0)+(tagHit?2:0)+(hasText?9:0)
    if(score<4)continue
    const evidence=[ids&&'元素 ID',cls&&'类名',selector&&'选择器',hasText&&'可见文案',rule&&(rule.file===base?'同名样式表与规则':'样式规则')].filter(Boolean)
    hits.push({file,line:i+1,kind:style||rule&&!tagHit?'样式':'组件',evidence,score})
    if(hits.length>=60)break
  }
  return hits.sort((a,b)=>b.score-a.score).slice(0,4)
}

export async function findPreviewSource(cwd,input) {
  const pick=normalizePick(input)
  const root=await realpath(cwd)
  const pending=[root],results=[]
  let scanned=0,bytes=0,seen=0,truncated=false
  outer:while(pending.length) {
    const dir=pending.shift()
    let entries
    try {entries=await readdir(dir,{withFileTypes:true})} catch {continue}
    entries.sort((a,b)=>Number(b.name==='src')-Number(a.name==='src')||a.name.localeCompare(b.name))
    for(const entry of entries){
      if(++seen>12000||scanned>=1800||bytes>=20*1024*1024){truncated=true;break outer}
      const {name}=entry
      if(entry.isSymbolicLink()||name.startsWith('.')||skip.has(name.toLowerCase()))continue
      const file=join(dir,name)
      if(entry.isDirectory()){pending.push(file);continue}
      if(!entry.isFile()||!source.test(name)||/\.min\.|(?:secret|credential|private[-_]?key)/i.test(name))continue
      try {
        const path=await realpath(file)
        const rel=relative(root,path)
        if(path!==file||isAbsolute(rel)||rel.startsWith('..'))continue
        const stat=await lstat(path)
        if(stat.size>650000||!stat.isFile()||stat.nlink!==1)continue
        const content=await readFile(path,'utf8')
        scanned++
        bytes+=stat.size
        if(!content.includes('\x00'))results.push(...search(content,rel.replaceAll('\\','/'),pick))
      }catch{}
    }
  }
  results.sort((a,b)=>b.score-a.score||a.file.localeCompare(b.file)||a.line-b.line)
  const matches=['组件','样式'].flatMap(kind=>results.filter(r=>r.kind===kind).slice(0,4))
  return {pick,matches,scanned,truncated}
}
