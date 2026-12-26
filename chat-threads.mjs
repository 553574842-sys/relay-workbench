// Existing single runs are independent. A relay, including retries, has one root.
export function createChatThreads(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_replies(
      run INTEGER PRIMARY KEY REFERENCES runs(id), root INTEGER NOT NULL REFERENCES runs(id)
    );
    CREATE TABLE IF NOT EXISTS chat_labels(
      root INTEGER PRIMARY KEY REFERENCES runs(id), name TEXT, state TEXT NOT NULL DEFAULT 'active'
    );
    CREATE INDEX IF NOT EXISTS chat_replies_root ON chat_replies(root);
    CREATE INDEX IF NOT EXISTS chat_batch_runs ON relay_members(batch,run);
    CREATE VIEW IF NOT EXISTS chat_members AS
      SELECT r.id AS run,r.project,m.batch,coalesce(c.root,
        (SELECT min(run) FROM relay_members WHERE batch=m.batch),r.id) AS thread
      FROM runs r LEFT JOIN relay_members m ON m.run=r.id LEFT JOIN chat_replies c ON c.run=r.id;
  `)
  const find = db.prepare('SELECT thread FROM chat_members WHERE project=? AND run=?')
  function root(project,run) {
    const result = Number.isSafeInteger(run) && find.get(project,run)
    if (!result) throw Error('当前项目中找不到这条对话，请重新选择。')
    return result.thread
  }
  function attach(project,run,parent) {
    const thread=root(project,parent)
    if(root(project,run)!==run || thread>=run) throw Error('对话来源无效。')
    db.prepare('INSERT INTO chat_replies(run,root) VALUES(?,?)').run(run,thread)
  }
  const summaries=db.prepare(`
    WITH groups AS (
      SELECT thread,max(run) AS last,count(*) AS count FROM chat_members WHERE project=? GROUP BY thread
    )
    SELECT g.thread AS id,g.last,g.count,coalesce(l.state,'active') AS state,
      coalesce(l.name,nullif(b.name,''),substr(first.task,1,100)) AS title,
      CASE WHEN r.status='running' OR (b.status NOT IN ('waiting','paused','running')
        AND NOT EXISTS (SELECT 1 FROM relay_members member WHERE member.batch=b.id AND member.run=g.last))
        THEN r.status ELSE coalesce(b.status,r.status) END AS status,b.id AS batch
    FROM groups g JOIN runs r ON r.id=g.last JOIN runs first ON first.id=g.thread
      LEFT JOIN chat_labels l ON l.root=g.thread
      LEFT JOIN relay_members m ON m.run=g.thread LEFT JOIN relay_batches b ON b.id=m.batch
    ORDER BY g.last DESC`)
  function list(project) { return summaries.all(project) }
  function manage(project,{id,action,name,confirm}) {
    const row=list(project).find(item=>item.id===id)
    if (!row) throw Error('当前项目中找不到这条对话。')
    if(action==='rename') {
      if (typeof name!=='string' || !name.trim() || name.trim().length>80) throw Error('请输入 1 至 80 个字符的任务名。')
      db.prepare('INSERT INTO chat_labels(root,name) VALUES(?,?) ON CONFLICT(root) DO UPDATE SET name=excluded.name').run(id,name.trim())
    } else {
      const state=new Map([['archive','archived'],['delete','deleted'],['restore','active']]).get(action)
      if (!state || action==='delete' && confirm!==true) throw Error('请先确认删除任务。')
      if (action!=='restore' && ['running','waiting','paused','waiting_external'].includes(row.status))
        throw Error('请先处理运行中、待确认或已暂停的任务。')
      db.prepare('INSERT INTO chat_labels(root,state) VALUES(?,?) ON CONFLICT(root) DO UPDATE SET state=excluded.state').run(id,state)
    }
    return {ok:true}
  }
  function active(project,run) {
    const id=root(project,run)
    if (db.prepare("SELECT 1 FROM chat_labels WHERE root=? AND state!='active'").get(id))
      throw Error('这条对话已归档或删除，请先恢复。')
    return id
  }
  return { root,attach,list,manage,active }
}
