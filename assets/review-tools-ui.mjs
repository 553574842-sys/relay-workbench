const get=id=>document.getElementById(id)
function el(tag,text='',cls=''){
  const node=document.createElement(tag)
  node.textContent=text
  if(cls)node.className=cls
  return node
}
function button(text,fn){
  const b=el('button',text,'secondary')
  b.type='button'
  b.onclick=fn
  return b
}
function dialog(title){
  const box=el('dialog')
  box.className='review-action'
  box.setAttribute('aria-label',title)
  const top=el('div','','section-bar')
  const status=el('p','','error')
  status.setAttribute('role','alert')
  const close=button('关闭',()=>box.close())
  top.append(el('h2',title),close)
  const body=el('div','','panel-fields')
  box.append(top,body,status)
  document.body.append(box)
  box.onclose=()=>box.remove()
  box.showModal()
  return {box,body,status,close}
}

export function sourceText(review,index,labels){
  const reasons={tool:'文件编辑记录',snapshot:'运行前后快照有变化',claimed:'仅 Agent 自述'}
  const items=(review.sources[index]||[]).map(r=>(labels[r.agent]||r.agent)+' #'+r.run+' · '+reasons[r.basis])
  const notes=[review.revision,review.feedback].flatMap(r=>r?.notes||[]).filter(n=>n.path===review.files[index].path)
  if(!items.length)items.push('无法确认修改者')
  if(notes.length)items.push('人工批注 '+notes.length+' 条')
  return items.join(' / ')
}

export async function compare({view,api,labels,statuses}) {
  const {box,body,status}=dialog('对比方案')
  box.classList.add('compare-reviews')
  const select=el('select'), file=el('select')
  select.setAttribute('aria-label','选择对比接力')
  file.setAttribute('aria-label','选择对比文件')
  const grid=el('div','','review-compare-grid')
  const base=el('p','同一项目 · Git 基线 '+view.review.base.slice(0,12)+' · 只读对比','muted')
  body.append(base,select,file,grid)
  const name=r=>'#'+r.id+' '+(r.name||'接力')+' · '+(r.undone?'已撤销应用':statuses[r.status]||r.status)
  for(const r of view.review.alternatives)select.add(new Option(name(r)+' · '+r.files+' 个文件',r.id))
  let seq=0
  async function choose(){
    const version=++seq
    const right=view.review.alternatives.find(r=>r.id===Number(select.value))
    status.textContent=''
    file.replaceChildren()
    grid.replaceChildren()
    try {
      const other=await api('relay/review',{project:view.project,id:right.id})
      if(!box.open||version!==seq)return
      if(other.base!==view.review.base)throw Error('方案的 Git 基线已变化。')
      const current=view.review.files[view.selection?.index]?.path
      const left=view.review
      const paths=new Set([...left.files,...other.files].map(f=>f.path))
      for(const path of paths)file.add(new Option(path,path,false,path===current))
      function column(record,review){
        const col=el('section')
        const tests=review.runs.filter(r=>r.tests).map(r=>(labels[r.agent]||r.agent)+' #'+r.id+' '+(r.tests==='passed'?'通过':r.tests==='failed'?'失败':'未核实'))
        col.append(el('strong',name(record)),el('p',tests.join(' · ')||'无已记录的测试结果','muted'))
        grid.append(col)
        const index=review.files.findIndex(f=>f.path===file.value)
        if(index===-1){col.append(el('p','此方案未改动这个文件。'));return}
        col.append(el('small',sourceText(review,index,labels),'muted'))
        const pre=el('pre','读取差异…')
        const bar=el('div','','actions')
        col.append(pre,bar)
        async function page(pageAt){
          bar.replaceChildren()
          try{
            const res=await api('relay/review',{project:view.project,id:record.id,file:index,pageAt,token:review.token})
            pre.textContent=res.diff
            pre.scrollTop=0
            if(res.previous!=null)bar.append(button('上一段',()=>page(res.previous)))
            if(res.next!=null)bar.append(button('下一段',()=>page(res.next)))
          }catch(e){pre.textContent=e.message}
        }
        void page(0)
      }
      file.onchange=()=>{
        grid.replaceChildren()
        column(view.relay,left)
        column({...right,status:other.status,undone:other.application?.undone},other)
      }
      file.onchange()
    }catch(e){status.textContent=e.message}
  }
  select.onchange=choose
  await choose()
}

export async function undoReview({view,manage,done}){
  const {box,body,status,close}=dialog('撤销本次应用')
  try{
    const {files,origin,ticket,blocked}=await manage(view,'preview-undo')
    if(!box.open)return
    body.append(el('strong','接力 #'+view.relay.id+' · '+origin),
      el('p','撤销这次应用对以下文件的修改。保留审阅、测试、待办和人工确认记录。'))
    const list=el('ul')
    for(const f of files)list.append(el('li',f.path+(f.changed?' · 应用后有变化':'')))
    body.append(list)
    if(blocked){status.textContent='应用后文件已变化，无法安全撤销。';return}
    let busy=false
    box.oncancel=e=>{if(busy)e.preventDefault()}
    const go=button('确认撤销这次应用',async()=>{
      if(busy)return
      busy=true
      close.disabled=go.disabled=true
      try{
        const result=await manage(view,'undo',{ticket})
        box.close()
        await done(result)
      }catch(e){status.textContent=e.message}
      finally{busy=false;close.disabled=false}
    })
    body.append(go)
  }catch(e){status.textContent=e.message}
}
