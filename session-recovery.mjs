// Only ordinary, unfinished, single-Agent turns are restartable here.
// A relay owns its checkpoint. External imports and history forks need their own context.
export function createRecovery(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_turns(
    run INTEGER PRIMARY KEY REFERENCES runs(id), stamp TEXT NOT NULL
  )`)
  const eligible=`FROM pending_turns k JOIN runs r ON r.id=k.run
    JOIN projects p ON p.id=r.project JOIN chat_members cm ON cm.run=r.id
    LEFT JOIN chat_labels l ON l.root=cm.thread
    WHERE r.status='interrupted' AND cm.batch IS NULL AND coalesce(l.state,'active')='active'
      AND NOT EXISTS (SELECT 1 FROM chat_members newer WHERE newer.thread=cm.thread AND newer.run>r.id)`
  const list=db.prepare(`SELECT r.project,r.id,cm.thread,p.cwd,r.created,r.agent,substr(r.task,1,110) AS title ${eligible}`)
  const read=db.prepare(`SELECT r.agent,r.mode,r.task,k.stamp,cm.thread ${eligible} AND r.project=? AND r.id=?`)
  const put=db.prepare('INSERT INTO pending_turns(run,stamp) VALUES (?,?)')
  const drop=db.prepare('DELETE FROM pending_turns WHERE run=?')
  const snapshot=db.prepare("UPDATE runs SET output=? WHERE id=? AND status='running'")
  function get(project,run) {return read.get(project,run)}
  function clear(project,run) {
    if (!get(project,run) || !drop.run(run).changes) throw Error('这条任务已处理或已有新的运行。')
  }
  function checkpoint(active) {
    for (const [id,live] of active) {
      if (!live.output || live.savedOutput===live.output) continue
      snapshot.run(live.output,id)
      live.savedOutput=live.output
    }
  }
  return { get,clear,checkpoint,list:()=>list.all(),watch:(run,stamp)=>put.run(run,stamp),finish:id=>drop.run(id) }
}
