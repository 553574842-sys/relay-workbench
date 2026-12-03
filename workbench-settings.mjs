import { maxReworks } from './relay.mjs'

export function createWorkbenchSettings(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      default_mode TEXT NOT NULL CHECK (default_mode IN ('review', 'write')),
      collapse_steps INTEGER NOT NULL CHECK (collapse_steps IN (0, 1)),
      rework_limit INTEGER NOT NULL CHECK (rework_limit BETWEEN 0 AND ${maxReworks})
    );
    INSERT OR IGNORE INTO workbench_settings VALUES (1, 'review', 0, ${maxReworks});
  `)
  const query = db.prepare('SELECT default_mode AS defaultMode, collapse_steps AS collapseSteps, rework_limit AS reworkLimit FROM workbench_settings WHERE id = 1')
  const update = db.prepare('UPDATE workbench_settings SET default_mode = ?, collapse_steps = ?, rework_limit = ? WHERE id = 1')
  function read() {
    const row = query.get()
    return { ...row, collapseSteps: Boolean(row.collapseSteps) }
  }

  function save(changes) {
    if (!changes || Object.keys(changes).length === 0 ||
        Object.keys(changes).some(key => !['defaultMode', 'collapseSteps', 'reworkLimit'].includes(key))) {
      throw Error('请选择要保存的设置。')
    }
    const next = { ...read(), ...changes }
    if (!['review', 'write'].includes(next.defaultMode)) throw Error('默认任务权限无效。')
    if (typeof next.collapseSteps !== 'boolean') throw Error('步骤折叠设置无效。')
    if (!Number.isInteger(next.reworkLimit) || next.reworkLimit < 0 || next.reworkLimit > maxReworks) {
      throw Error(`自动返工次数必须为 0 至 ${maxReworks} 次。`)
    }
    update.run(next.defaultMode, Number(next.collapseSteps), next.reworkLimit)
    return next
  }

  return { read, save }
}
