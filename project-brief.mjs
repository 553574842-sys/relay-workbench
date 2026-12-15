import {createHash} from 'node:crypto'

const digest=value=>createHash('sha256').update(value).digest('hex')

export function createProjectBrief(db) {
  // No prompt, draft or suggested text is retained by this counter.
  db.exec(`CREATE TABLE IF NOT EXISTS suggestion_feedback(
    project INTEGER NOT NULL REFERENCES projects(id), origin INTEGER NOT NULL REFERENCES runs(id),
    token TEXT NOT NULL, kind TEXT NOT NULL, shown TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    adopted TEXT, sent_run INTEGER REFERENCES runs(id), PRIMARY KEY(project,origin,token)
  );`)
  const counts=db.prepare(`SELECT min(shown) AS first,date(min(shown),'localtime') AS firstDay,
    count(*) AS shown,count(adopted) AS adopted,
    count(sent_run) AS sent,count(CASE WHEN r.status='done' THEN 1 END) AS finished
    FROM suggestion_feedback f LEFT JOIN runs r ON r.id=f.sent_run AND r.project=f.project WHERE f.project=?`)
  // Cohorts use the local date of first display. Adoption and the linked
  // run's current outcome belong to that cohort, even if they happen later.
  const periods=db.prepare(`WITH days AS (
    SELECT date(f.shown,'localtime') AS day, f.adopted, f.sent_run, r.status
    FROM suggestion_feedback f LEFT JOIN runs r ON r.id=f.sent_run AND r.project=f.project
    WHERE f.project=? AND f.shown >= datetime('now','localtime','start of day','-59 days','utc')
      AND f.shown <= CURRENT_TIMESTAMP
  )
  SELECT CASE WHEN day >= date('now','localtime','-29 days') THEN 'recent' ELSE 'previous' END AS period,
    count(DISTINCT day) AS days, count(*) AS shown, count(adopted) AS adopted,
    count(sent_run) AS sent, count(CASE WHEN status='done' THEN 1 END) AS finished,
    count(CASE WHEN status='failed' THEN 1 END) AS failed,
    count(CASE WHEN status='interrupted' THEN 1 END) AS stopped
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
  function issue(project,run,suggestion) {
    if(!suggestion) return null
    const token=digest(JSON.stringify([project,run,suggestion.kind,suggestion.text]))
    sessions.set(project,{run,token,kind:suggestion.kind})
    return {...suggestion,token}
  }
  function event(project,{run,token,action,sent}){
    const current=sessions.get(project)
    if(!current || current.run!==run || current.token!==token) return false
    const params=[project,run,token]
    if(action==='shown') {
      if(last.get(project)?.id!==run) return false
      db.prepare('INSERT OR IGNORE INTO suggestion_feedback(project,origin,token,kind) VALUES(?,?,?,?)').run(...params,current.kind)
      return true
    }
    if(action==='adopted')return !!db.prepare('UPDATE suggestion_feedback SET adopted=coalesce(adopted,CURRENT_TIMESTAMP) WHERE project=? AND origin=? AND token=?').run(...params).changes
    if(action==='sent' && Number.isSafeInteger(sent) && sent>run)
      return !!db.prepare(`UPDATE suggestion_feedback SET sent_run=? WHERE project=? AND origin=? AND token=?
        AND sent_run IS NULL AND adopted IS NOT NULL AND EXISTS (SELECT 1 FROM runs WHERE project=? AND id=?)`).run(sent,...params,project,sent).changes
    return false
  }
  return {read,issue,event}
}

// Use only a pinned commitment or unfinished work explicitly tied to this run.
// A local suggestion must never change agents or act as consent to apply a patch.
export function localFollowup(run,todos) {
  const target=todos.find(todo=>todo.pinned) || todos.find(todo=>todo.source===run.id)
  const name={codex:'Codex',claude:'Claude',dsh:'DSH',antigravity:'Antigravity'}[run.agent]
  if(!target || !name || run.status!=='done')return null
  return {kind:'draft',local:true,text:'@'+name+' 核对待办 #'+target.id+' 的来源和当前进度，列出尚未完成的步骤。'}
}
