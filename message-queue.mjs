import { randomUUID } from 'node:crypto'

// One durable FIFO per project and conversation. The generation is a compare-and-swap
// token for other panes and for async recall. No credentials or provider sessions here.
export function createMessageQueue(db, { snapshot, prepare, dispatch, idle, updated }) {
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_queue(
    thread INTEGER PRIMARY KEY REFERENCES runs(id), project INTEGER NOT NULL REFERENCES projects(id),
    version TEXT NOT NULL, anchor INTEGER NOT NULL, reason TEXT NOT NULL, items TEXT NOT NULL
  )`)
  const read = db.prepare('SELECT * FROM conversation_queue WHERE project=? AND thread=?')
  const ready = db.prepare("SELECT * FROM conversation_queue WHERE reason='' ORDER BY anchor")
  const write = db.prepare(`INSERT OR REPLACE INTO conversation_queue(thread,project,version,anchor,reason,items)
    VALUES(?,?,?,?,?,?)`)
  const remove = db.prepare('DELETE FROM conversation_queue WHERE project=? AND thread=?')
  const pending = new Set()
  function save(row) {
    if (!row.items.length) remove.run(row.project,row.thread)
    else write.run(row.thread,row.project,randomUUID(),row.anchor,row.reason,JSON.stringify(row.items))
  }
  function get(project,thread) {
    const row=read.get(project,thread)
    return row && {...row,items:JSON.parse(row.items)}
  }
  function show(project) {
    return db.prepare('SELECT thread,version,reason,items FROM conversation_queue WHERE project=?').all(project)
      .map(row=>({...row,items:JSON.parse(row.items).map(({id,message,mode,agent})=>({id,message,mode,agent}))}))
  }
  const latest=db.prepare(`SELECT r.id AS last,m.batch,coalesce(b.status,r.status) AS status FROM chat_members m
    JOIN runs r ON m.run=r.id LEFT JOIN relay_batches b ON b.id=m.batch
    LEFT JOIN chat_labels l ON l.root=m.thread
    WHERE m.project=? AND m.thread=? AND coalesce(l.state,'active')='active' ORDER BY m.run DESC LIMIT 1`)
  const member=db.prepare("SELECT 1 FROM relay_members WHERE batch=? AND run=?")
  function owner(project,thread) {
    const t=Number.isSafeInteger(thread) && latest.get(project,thread)
    if (!t) throw Error('请先打开当前项目中的原任务。')
    return t
  }
  function message(project,data,id=randomUUID()) {
    if (!['review','write'].includes(data.mode)) throw Error('请选择执行权限。')
    const {agent,stamp}=snapshot(project,data)
    return {id,message:data.message.trim(),mode:data.mode,agent,stamp}
  }
  function manage(project,data) {
    const {thread,action,id}=data
    const t=owner(project,thread)
    let row=get(project,thread)
    if ((row?.version ?? null)!==(data.version ?? null)) throw Error('队列已更新，请核对后再操作。')
    if (action==='add') {
      // A send can cross the completion event in flight. Accept the same turn
      // only; gate() still pauses on errors, stops and human decisions.
      if (!row && data.anchor!==t.last) throw Error('当前轮次已变化，请检查后重新发送。')
      row??={project,thread,anchor:t.last,reason:'',items:[]}
      if (row.items.length>=20) throw Error('当前任务最多排队 20 条消息。')
      row.items.push(message(project,data))
    } else {
      if (!row) throw Error('这条队列已结束。')
      const i=row.items.findIndex(item=>item.id===id)
      if (action==='pause') row.reason='已手动暂停'
      else if (action==='resume') {
        if (!row.reason) throw Error('当前队列未暂停。')
        if (['waiting','paused','waiting_external'].includes(t.status)) throw Error('请先处理原接力的确认或暂停事项。')
        if (t.status==='running' && t.last!==row.anchor) throw Error('请先等待当前任务结束。')
        check(project,row.items[0])
        row.anchor=t.last
        row.reason=''
        if (t.status!=='running') row.anchor=-t.last // explicit consent after failure or interruption
      } else if(i<0) throw Error('消息已发送或删除。')
      else if(action==='delete') row.items.splice(i,1)
      else if(action==='edit') {
        const item=message(project,{message:data.message,mode:row.items[i].mode},id)
        if (item.agent!==row.items[i].agent || item.stamp!==row.items[i].stamp) throw Error('Agent 或配置已变化，请删除后重新派活。')
        row.items[i]=item
      } else if(action==='up' && i>0) row.items.splice(i-1,0,...row.items.splice(i,1))
      else throw Error('无效的排队操作。')
    }
    save(row)
    updated()
    return {queued:row.items.length,version:get(project,thread)?.version}
  }
  function check(project,item) {
    const current=snapshot(project,item)
    if (item.stamp!==current.stamp || item.agent!==current.agent) throw Error('连接、模型、权限或项目约束已变，请恢复原配置或删除后重新派活。')
    return current.step
  }
  function hold(row,reason) {
    if (read.get(row.project,row.thread)?.version!==row.version) return
    save({...row,reason})
    updated()
  }
  function gate(row) {
    const t=owner(row.project,row.thread)
    if (t.status==='running') return false
    if (['waiting','paused','waiting_external'].includes(t.status)) return hold(row,'请先处理原接力，再手动继续队列。')
    if (t.last!==Math.abs(row.anchor) && !(t.batch && member.get(t.batch,row.anchor)))
      return hold(row,'原任务已有新的运行，请先核对。')
    if (row.anchor>0 && t.status!=='done') return hold(row,'上一轮未正常完成，请检查后继续。')
    return idle(row.project)
  }
  async function drain(row) {
    const {thread,project,version}=row
    pending.add(project)
    try {
      if (!gate(row)) return
      const item=row.items[0]
      await prepare(project,check(project,item))
      if (read.get(project,thread)?.version!==version || !gate(row)) return
      // Consume inside the same transaction that creates the new run.
      dispatch(project,thread,check(project,item),run=>{
        if (read.get(project,thread)?.version!==version) throw Error('队列已更新。')
        save({...row,anchor:run,items:row.items.slice(1)})
      },item.stamp)
    } catch (error) {
      hold(row,String(error.message || '派活失败，请检查设置。').slice(0,240))
    } finally { pending.delete(project) }
  }
  function tick() {
    for(const row of ready.all()) {
      if (!pending.has(row.project)) void drain({...row,items:JSON.parse(row.items)})
    }
  }
  function recover() {
    for (const row of ready.all()) save({...row,items:JSON.parse(row.items),reason:'服务已重启，请核对进度后手动继续。'})
  }
  return {show,manage,tick,recover,has:(project,thread)=>!!read.get(project,thread),
    busy:()=>pending.size>0||!!ready.get(),
    paused:()=>db.prepare(`SELECT q.thread AS id,q.project,p.cwd,q.reason,r.created,substr(r.task,1,110) AS title
      FROM conversation_queue q JOIN projects p ON p.id=q.project JOIN runs r ON r.id=q.thread WHERE q.reason!=''`).all()}
}
