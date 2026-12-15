// The shared store accepts only stable identifiers. It cannot carry a project's
// free text, credentials, sources, model settings, tools or permissions.
export const options = [
  { key:'language', label:'回复语言', values:{ zh:'用简体中文回复', en:'用英语回复', traditional:'用繁体中文回复' } },
  { key:'length', label:'说明方式', values:{ concise:'先说结论，简短说明', plain:'用通俗语言逐步解释', detailed:'列出操作、原因和验证过程' } },
  { key:'progress', label:'进度反馈', values:{ checklist:'区分已完成、剩余和阻塞事项', facts:'区分事实、推测和尚未验证的信息' } },
  { key:'examples', label:'举例习惯', values:{ sample:'用一个简单例子说明', compare:'优先使用前后对比' } },
]
export function createPersonalPreferences(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_preferences(
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, choices TEXT NOT NULL);
    INSERT OR IGNORE INTO personal_preferences VALUES(1,0,'{}');`)
  const row = db.prepare('SELECT revision,choices FROM personal_preferences WHERE id=1')
  const update = db.prepare('UPDATE personal_preferences SET choices=?, revision=revision+1 WHERE id=1 AND revision=?')
  function read() {
    const saved = row.get()
    const choices = JSON.parse(saved.choices)
    const text = options.flatMap(({key,values})=>Object.hasOwn(values,choices[key]) ? [values[choices[key]]] : [])
    return { revision:saved.revision, choices, options, text }
  }
  function save({choices,revision,confirm}) {
    if (confirm !== true || !Number.isSafeInteger(revision) || !choices || typeof choices !== 'object' || Array.isArray(choices))
      throw Error('需要明确确认跨项目共享的偏好。')
    for (const [key,id] of Object.entries(choices)) {
      const group = options.find(item => item.key === key)
      if (!group || typeof id !== 'string' || !Object.hasOwn(group.values,id))
        throw Error('全局偏好仅允许选择通用选项。')
    }
    if (!update.run(JSON.stringify(choices),revision).changes) throw Error('偏好已变化，请重新打开后核对。')
    return read()
  }
  return { read,save }
}
