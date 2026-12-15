import {decisionKey} from './conversation-learning.mjs'

// Only flag same-subject numerical or polarity changes. Never rewrite a decision
// on the strength of similarity or a failed run.
function comparison(text) {
  return decisionKey(text).replace(/\s+/g,'').replace(/\d+(?:\.\d+)?/g,'#')
    .replace(/不允许|不可以|不需要|禁止|允许|不得|不要|必须|不能|可以|需要|不可|不得|无需/g,'')
}
export function conflictsFor(row,active) {
  if (row.status !== 'candidate') return []
  const subject=comparison(row.key)
  if (subject.length < 4) return []
  return active.filter(item=>item.id!==row.base && item.id!==row.merge_target &&
    decisionKey(item.key)!==decisionKey(row.key) && comparison(item.key)===subject).map(item=>item.id)
}

export function createLifecycle(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_lifecycle (
    memory INTEGER PRIMARY KEY REFERENCES project_memory_versions(id) ON DELETE CASCADE,
    expires INTEGER, restored_from INTEGER REFERENCES project_memory_versions(id)
  );
  CREATE TABLE IF NOT EXISTS memory_replacements (
    prior INTEGER PRIMARY KEY REFERENCES project_memory_versions(id),
    replacement INTEGER NOT NULL REFERENCES project_memory_versions(id)
  );`)
  const pending=db.prepare(`SELECT v.id FROM memory_lifecycle l JOIN project_memory_versions v ON l.memory=v.id
    WHERE v.project=? AND v.status='active' AND l.expires<=?`)
  const expire=db.prepare("UPDATE project_memory_versions SET status='expired',ended=CURRENT_TIMESTAMP WHERE id=? AND project=? AND status='active' AND id IN (SELECT memory FROM memory_lifecycle WHERE expires<=?)")
  function sweep(project) {
    const now=Date.now()
    for(const {id} of pending.all(project,now)) expire.run(id,project,now)
  }
  function setDays(row,days) {
    if (![0,7,30,90].includes(days)) throw Error('请选择有效期或取消到期时间。')
    db.prepare(`INSERT INTO memory_lifecycle(memory,expires) VALUES(?,?)
      ON CONFLICT(memory) DO UPDATE SET expires=excluded.expires`).run(row.id,days ? Date.now()+days*86400000 : null)
  }
  function replace(project,row,active,expected) {
    const ids=conflictsFor(row,active)
    if (!ids.length && !expected?.length) return
    if (!ids.length || !Array.isArray(expected) || expected.length!==ids.length || !ids.every(id=>expected.includes(id)))
      throw Error('存在不同的生效记忆，请先核对原文，再决定替换或编辑适用条件。')
    for(const id of ids) {
      db.prepare("UPDATE project_memory_versions SET status='superseded',ended=CURRENT_TIMESTAMP WHERE id=? AND project=? AND status='active'").run(id,project)
      db.prepare("INSERT INTO memory_replacements(prior,replacement) VALUES(?,?)").run(id,row.id)
    }
  }
  return {sweep,setDays,replace}
}
