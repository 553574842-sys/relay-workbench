export function connectQueue({get,button,element,api,refresh}) {
  const list=get('message-queue')
  const dialog=get('queue-editor')
  const text=get('queue-text')
  const error=get('queue-error')
  let signature
  const control=(label,fn)=>button(label,fn,'secondary')
  get('queue-cancel').onclick=()=>dialog.close()
  function render(project,q,running) {
    const next=JSON.stringify([project,q,running])
    if (signature===next) return
    signature=next
    list.replaceChildren()
    list.hidden=!q && !running
    if(list.hidden) return
    if (!q) {
      list.append(element('span','发送后加入当前任务队列','muted'))
      return
    }
    const change=async(action,item)=>{
      try {
        const body={project,thread:q.thread,version:q.version,id:item?.id,action}
        if(action==='edit') {
          // Hold before exposing an editable copy, even if the running turn ends.
          if (!q.reason) body.version=(await api('queue',{...body,action:'pause'})).version
          text.value=item.message
          error.textContent=''
          dialog.showModal()
          text.focus()
          get('queue-edit-form').onsubmit=async event=>{
            event.preventDefault()
            try {
              await api('queue',{...body,message:text.value})
              dialog.close()
            } catch(e) {error.textContent=e.message}
            finally {void refresh()}
          }
        } else await api('queue',body)
      } catch(e) {get('status').textContent=e.message}
      finally {void refresh()}
    }
    const bar=element('div',null,'queue-row')
    bar.append(element('strong',(q.reason?'已暂停':'排队中')+' · '+q.items.length),
      element('span',q.reason || '当前轮结束后按顺序发送','muted'),
      control(q.reason?'继续队列':'暂停',()=>change(q.reason?'resume':'pause')))
    list.append(bar)
    for (const [i,item] of q.items.entries()) {
      const line=element('div',null,'queue-row')
      const label=element('span',item.message,'queue-body')
      label.title=item.message
      line.append(element('small',(i+1)+' · '+(item.mode==='review'?'只读':'可修改'),'muted'),label)
      if (i) line.append(control('上移',()=>change('up',item)))
      line.append(control('编辑',()=>change('edit',item)),control('删除',()=>change('delete',item)))
      list.append(line)
    }
  }
  return render
}
