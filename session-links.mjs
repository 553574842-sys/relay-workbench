// Optional, explicitly selected excerpts. A link never grants access to the
// parent directory, neighbouring transcripts, or future turns.
export function createSessionLinks(db, history) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_project_links (
    history_id TEXT PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
    source TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
    signature TEXT NOT NULL, count INTEGER NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP
  )`)
  const row = db.prepare(`SELECT project, cwd, source, first, last, signature, count FROM session_project_links
    JOIN projects ON projects.id=session_project_links.project WHERE history_id=?`)
  const find = id => row.get(id)
  function check(ref) {
    const link = find(ref.id)
    if ((ref.linkStamp ?? null) !== (link?.signature ?? null)) throw Error('会话关联已更新，请重新打开。')
    return link
  }
  const save = db.prepare(`INSERT INTO session_project_links (history_id, project, source, first, last, signature, count)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(history_id) DO UPDATE SET
    project=excluded.project, source=excluded.source, first=excluded.first, last=excluded.last,
    signature=excluded.signature, count=excluded.count, created=CURRENT_TIMESTAMP`)
  const remove = db.prepare('DELETE FROM session_project_links WHERE history_id=?')
  async function change(ref, target, cancelled) {
    if (ref.action === 'unlink') {
      if (!check(ref)) throw Error('没有可解除的关联。')
      remove.run(ref.id)
      return {}
    }
    if (!target || target.cwd !== ref.destination || ref.source === target.cwd)
      throw Error('请核对目标项目，请勿关联原目录。')
    const range = { source:ref.source, project:target.id, first:ref.first, last:ref.last }
    const { signature, count } = await history.extractRange(ref,range,null,cancelled)
    if (cancelled?.()) throw Error('已取消关联。')
    check(ref)
    save.run(ref.id,target.id,ref.source,ref.first,ref.last,signature,count)
    return find(ref.id)
  }
  function annotate(items) {
    const links = new Map(db.prepare('SELECT history_id, project, first, last, count, signature, source, cwd FROM session_project_links JOIN projects ON project=projects.id')
      .all().map(({history_id,...link})=>[history_id,link]))
    return items.map(item => {
      const link = links.get(item.id)
      return link ? { ...item, link, linkStamp:link.signature } : item
    })
  }
  return { change, check, find, annotate }
}
