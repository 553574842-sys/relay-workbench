import { maxReworks } from './relay.mjs'
import { typeOptions } from './assets/typography.mjs'

const options = new Map(Object.entries({
  ...typeOptions, sendKey: ['ctrl','enter'], suggestions: [true,false],
  terminalSize: [12,13,14,16,18], terminalLines: [500,2000,5000,10000],
  previewZoom: [80,90,100,110,125,150],
  presetAgent: ['', 'Codex', 'Claude', 'DSH', 'Antigravity', 'GrokBot'],
  presetTask: ['', 'plan', 'review', 'test'],
}))

export function createWorkbenchSettings(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      default_mode TEXT NOT NULL CHECK (default_mode IN ('review', 'write')),
      collapse_steps INTEGER NOT NULL CHECK (collapse_steps IN (0, 1)),
      rework_limit INTEGER NOT NULL CHECK (rework_limit BETWEEN 0 AND ${maxReworks})
    );
    CREATE TABLE IF NOT EXISTS workbench_preferences (
      name TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    INSERT OR IGNORE INTO workbench_settings VALUES (1, 'review', 0, ${maxReworks});
  `)
  const query = db.prepare('SELECT default_mode AS defaultMode, collapse_steps AS collapseSteps, rework_limit AS reworkLimit FROM workbench_settings WHERE id = 1')
  const update = db.prepare('UPDATE workbench_settings SET default_mode = ?, collapse_steps = ?, rework_limit = ? WHERE id = 1')
  const extras = db.prepare('SELECT name,value FROM workbench_preferences')
  const set = db.prepare('INSERT OR REPLACE INTO workbench_preferences(name,value) VALUES (?,?)')
  function read() {
    const row = query.get()
    for (const {name,value} of extras.all()) {
      const item = options.get(name)?.find(option => JSON.stringify(option) === value)
      if (item !== undefined) row[name] = item
    }
    return { ...row, collapseSteps: Boolean(row.collapseSteps) }
  }

  function save(changes) {
    if (!changes || Object.keys(changes).length === 0 ||
        Object.keys(changes).some(key => !options.has(key) && !['defaultMode', 'collapseSteps', 'reworkLimit'].includes(key))) {
      throw Error('请选择要保存的设置。')
    }
    const next = { ...read(), ...changes }
    if (!['review', 'write'].includes(next.defaultMode)) throw Error('默认任务权限无效。')
    if (typeof next.collapseSteps !== 'boolean') throw Error('步骤折叠设置无效。')
    if (!Number.isInteger(next.reworkLimit) || next.reworkLimit < 0 || next.reworkLimit > maxReworks) {
      throw Error(`自动返工次数必须为 0 至 ${maxReworks} 次。`)
    }
    const extra = Object.entries(changes).filter(([name]) => options.has(name))
    for (const [name,value] of extra) if (!options.get(name).includes(value)) throw Error('偏好选项无效，请重新选择。')
    db.exec('SAVEPOINT save_preferences')
    try {
      update.run(next.defaultMode, Number(next.collapseSteps), next.reworkLimit)
      for (const [name,value] of extra) set.run(name,JSON.stringify(value))
      db.exec('RELEASE save_preferences')
    } catch (error) {
      db.exec('ROLLBACK TO save_preferences; RELEASE save_preferences')
      throw error
    }
    return next
  }

  return { read, save }
}
