import {createHash} from 'node:crypto'

const digest=value=>createHash('sha256').update(value).digest('hex')

export function createProjectBrief(db) {
  // No prompt, draft or suggested text is retained by this counter.
  db.exec(`CREATE TABLE IF NOT EXISTS suggestion_feedback(
    project INTEGER NOT NULL REFERENCES projects(id), origin INTEGER NOT NULL REFERENCES runs(id),
    token TEXT NOT NULL, kind TEXT NOT NULL, shown TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    adopted TEXT, sent_run INTEGER REFERENCES runs(id), PRIMARY KEY(project,origin,token)
  );`)
  // A resumed relay returns its first run ID. Attribute the result to the
  // whole relay, including its confirmation gate and any later test failure.
  const outcomes=`SELECT f.shown,f.adopted,f.sent_run,b.id AS batch,
      CASE WHEN m.batch IS NULL THEN r.status ELSE b.status END AS status
    FROM suggestion_feedback f
    LEFT JOIN runs r ON r.id=f.sent_run AND r.project=f.project
    LEFT JOIN relay_members m ON m.run=r.id
    LEFT JOIN relay_batches b ON b.id=m.batch AND b.project=f.project
    WHERE f.project=?`
  const totals=`count(*) AS shown, count(adopted) AS adopted, count(sent_run) AS sent,
    count(CASE WHEN status IN ('done','confirmed') THEN 1 END) AS finished`
  const counts=db.prepare(`SELECT min(shown) AS first,date(min(shown),'localtime') AS firstDay,
    count(batch) AS relays, ${totals} FROM (${outcomes})`)
  // Cohorts use the local date of first display. Adoption and the linked
  // run's current outcome belong to that cohort, even if they happen later.
  const periods=db.prepare(`WITH days AS (
    SELECT date(shown,'localtime') AS day, adopted, sent_run, status FROM (${outcomes})
    WHERE shown >= datetime('now','localtime','start of day','-59 days','utc')
      AND shown <= CURRENT_TIMESTAMP
  )
  SELECT CASE WHEN day >= date('now','localtime','-29 days') THEN 'recent' ELSE 'previous' END AS period,
    count(DISTINCT day) AS days, ${totals},
    count(CASE WHEN status='failed' THEN 1 END) AS failed,
    count(CASE WHEN status='interrupted' THEN 1 END) AS stopped,
    count(CASE WHEN status='rejected' THEN 1 END) AS rejected,
    count(CASE WHEN status='revised' THEN 1 END) AS revised
    FROM days GROUP BY period`)
  const held=db.prepare("SELECT id,status FROM relay_batches WHERE project=? AND status IN ('waiting','paused','running') ORDER BY id DESC")
  const pending=db.prepare("SELECT id,state FROM todos WHERE project=? AND state='open' ORDER BY pinned DESC,id DESC")
  const last=db.prepare("SELECT id,agent,status FROM runs WHERE project=? ORDER BY id DESC LIMIT 1")
  const sessions=new Map()
  function read(project){
    const open=pending.all(project)
    const relays=held.all(project)
    const suggestions=counts.get(project)
    suggestions.periods={}
    if (suggestions.shown) for (const {period,...metrics} of periods.all(project)) suggestions.periods[period]=metrics
    return { open:open.length,next:open[0]?.id,relays:relays.slice(0,6),total:relays.length,
      latest:last.get(project), suggestions }
  }
  const signature=(project,run,kind,text)=>digest(JSON.stringify([project,run,kind,text]))
  const markSent=db.prepare(`UPDATE suggestion_feedback SET sent_run=?
    WHERE project=? AND origin=? AND token=? AND sent_run IS NULL AND adopted IS NOT NULL
    AND EXISTS (SELECT 1 FROM runs WHERE project=? AND id=?)`)
  const pendingLaunch=db.prepare(`SELECT 1 FROM runs r WHERE r.project=? AND r.id=?
    AND NOT EXISTS (SELECT 1 FROM suggestion_feedback WHERE project=? AND origin=? AND token=? AND sent_run IS NOT NULL)`)
  function issue(project,run,suggestion) {
    if(!suggestion) return null
    const token=signature(project,run,suggestion.kind,suggestion.text)
    // Multiple windows may display different suggestions for the same project.
    if(!sessions.has(project))sessions.set(project,new Map())
    const issued=sessions.get(project)
    if(!issued.has(token))issued.set(token,{run,kind:suggestion.kind})
    if(issued.size>64)issued.delete(issued.keys().next().value)
    return {...suggestion,token}
  }
  function event(project,{run,token,action}){
    const current=sessions.get(project)?.get(token)
    if(!current || current.run!==run) return false
    const params=[project,run,token]
    if(action==='shown') {
      if(!current.pending && last.get(project)?.id!==run) return false
      db.prepare('INSERT OR IGNORE INTO suggestion_feedback(project,origin,token,kind) VALUES(?,?,?,?)').run(...params,current.kind)
      return true
    }
    if(action!=='adopted')return false
    const recorded=db.prepare('UPDATE suggestion_feedback SET adopted=coalesce(adopted,CURRENT_TIMESTAMP) WHERE project=? AND origin=? AND token=?').run(...params).changes
    if(recorded && current.pending){
      markSent.run(current.pending,...params,project,current.pending)
      delete current.pending
    }
    return !!recorded
  }
  // Only a successful launch can link feedback. Recompute the signature from
  // the actual submission, even when its draft was restored after a restart.
  function submitted(project,data,sent,todo) {
    const {run,token}=data.suggestion||{}
    if(!Number.isSafeInteger(run)||!Number.isSafeInteger(sent)||sent<=run)return false
    if(todo ? data.note || todo.source!==run : data.handoff!=null || data.branch!=null || typeof data.message!=='string')return false
    const expected=todo ? signature(project,run,'resume','继续修复待办 #'+todo.id) : signature(project,run,'draft',data.message)
    if(token!==expected)return false
    if(markSent.run(sent,project,run,token,project,sent).changes)return true
    // The launch response may beat the ordered shown/adopted events.
    const current=sessions.get(project)?.get(token)
    if(current && !current.pending && pendingLaunch.get(project,sent,project,run,token))current.pending=sent
    return false
  }
  return {read,issue,event,submitted}
}

const reviewTask=id=>'核对待办 #'+id+' 的来源和当前进度，列出尚未完成的步骤。'

// A check can succeed without completing the underlying todo. Only skip the
// same version during a continuous series of checks in this project.
export function createTodoChecks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS suggestion_todo_checks(
    run INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    todo INTEGER NOT NULL REFERENCES todos(id) ON DELETE CASCADE, revision INTEGER NOT NULL
  )`)
  const mark=db.prepare(`INSERT INTO suggestion_todo_checks(run,todo,revision)
    SELECT r.id,t.id,coalesce(v.revision,0) FROM runs r
    JOIN todos t ON t.project=r.project LEFT JOIN memory_todo_revisions v ON v.todo=t.id
    WHERE r.id=? AND t.id=? AND t.state='open'`)
  const recent=db.prepare(`SELECT r.id,r.status,c.todo,c.revision=coalesce(v.revision,0) AS unchanged
    FROM runs r LEFT JOIN suggestion_todo_checks c ON c.run=r.id
    LEFT JOIN memory_todo_revisions v ON v.todo=c.todo
    WHERE r.project=? ORDER BY r.id DESC`)
  const candidates=db.prepare(`SELECT id,pinned,source FROM todos WHERE project=? AND state='open'
    AND (pinned=1 OR source IN (SELECT value FROM json_each(?)))
    ORDER BY pinned DESC,CASE WHEN NOT pinned THEN source END DESC,id DESC`)
  function record(run,task) {
    const todo=Number(/^核对待办 #(\d+)/.exec(task)?.[1])
    if(Number.isSafeInteger(todo) && task===reviewTask(todo))mark.run(run,todo)
  }
  function remaining(project) {
    const checked=new Set(), sources=new Set()
    let checking=false
    for(const row of recent.iterate(project)){
      if(row.status!=='done')break
      sources.add(row.id)
      if(row.todo==null)break
      checking=true
      if(row.unchanged)checked.add(row.todo)
    }
    if(!checking)return null
    // Keep other commitments from the original run, even after 12 checks.
    const todos=candidates.all(project,JSON.stringify([...sources])).filter(item=>!checked.has(item.id))
    return {todos,sources}
  }
  return {record,remaining}
}

// Use only a pinned commitment or work tied to this run or its checklist.
// A local suggestion must never change agents or act as consent to apply a patch.
export function localFollowup(run,todos,sources) {
  const target=todos.find(todo=>todo.pinned) || todos.find(todo=>todo.source===run.id || sources?.has(todo.source))
  const name={codex:'Codex',claude:'Claude',dsh:'DSH',antigravity:'Antigravity'}[run.agent]
  if(!target || !name || run.status!=='done')return null
  return {kind:'draft',local:true,text:'@'+name+' '+reviewTask(target.id)}
}
