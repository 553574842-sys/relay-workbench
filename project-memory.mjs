import { createHash, randomUUID } from 'node:crypto'

const types = new Set(['note', 'workflow', 'repair', 'efficiency'])
const normalize = text => text.trim().normalize('NFKC').toLowerCase()
const significant = new Set('查找 查阅 找回 使用 引用 记忆 项目 待办 核对 继续 验证 运行 测试 结果 来源 任务 文件'.split(' '))
const words = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })

function hideRetiredText(value, fact) {
  const marker = '[过时或已删除的记忆]'
  const folded = value.normalize('NFKC').toLowerCase()
  if (!folded.includes(fact)) return value
  const pattern = RegExp.escape(fact)
  const wholeLine = fact.length < 8
  const matches = folded.matchAll(new RegExp(wholeLine ? '^([ \\t]*)(' + pattern + ')(?=[ \\t]*$)' : '(' + pattern + ')', 'gmu'))
  let output = value
  let offsets
  for (const match of [...matches].reverse()) {
    const start = match.index + (wholeLine ? match[1].length : 0)
    if (folded.length !== value.length || folded !== value.toLowerCase()) {
      offsets ??= [...graphemes.segment(value)].flatMap(({ segment, index }) =>
        Array(segment.normalize('NFKC').toLowerCase().length).fill(index))
    }
    const from = offsets ? offsets[start] : start
    const to = offsets ? offsets[start + fact.length] ?? value.length : start + fact.length
    output = output.slice(0, from) + marker + output.slice(to)
  }
  return output
}

export function createProjectMemory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_memory_versions (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      entry TEXT NOT NULL, version INTEGER NOT NULL, base INTEGER, merge_target INTEGER,
      text TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, sources TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'candidate', origin TEXT,
      created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, effective TEXT, ended TEXT,
      UNIQUE(project, entry, version), UNIQUE(project, origin)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS project_memory_current ON project_memory_versions(project,entry) WHERE status = 'active';
    CREATE TRIGGER IF NOT EXISTS project_memory_hide_deleted_todo
      AFTER UPDATE OF state ON todos WHEN new.state = 'deleted' AND old.state != 'deleted'
    BEGIN
      UPDATE project_memory_versions SET status = 'invalidated', ended = CURRENT_TIMESTAMP
      WHERE project = new.project AND status = 'active' AND EXISTS (
        SELECT 1 FROM json_each(sources) WHERE json_extract(value, '$.kind') = 'todo' AND json_extract(value, '$.id') = new.id
      );
    END;
  `)
  const all = db.prepare('SELECT * FROM project_memory_versions WHERE project = ? ORDER BY id DESC')
  const one = db.prepare('SELECT * FROM project_memory_versions WHERE project = ? AND id = ?')
  const current = db.prepare("SELECT * FROM project_memory_versions WHERE project = ? AND status = 'active' ORDER BY id DESC")
  const retired = db.prepare("SELECT id,key FROM project_memory_versions WHERE project = ? AND effective IS NOT NULL AND status IN ('superseded','deleted','invalidated') ORDER BY id")
  const runReference = db.prepare("SELECT id FROM runs WHERE project = ? AND id = ? AND status != 'running'")
  const todoReference = db.prepare("SELECT id FROM todos WHERE project = ? AND id = ? AND state != 'deleted'")
  const next = db.prepare('SELECT coalesce(max(version),0)+1 AS version FROM project_memory_versions WHERE project = ? AND entry = ?')
  const change = db.prepare("UPDATE project_memory_versions SET status = ?, ended = CURRENT_TIMESTAMP WHERE project = ? AND id = ?")
  const insert = db.prepare(`INSERT INTO project_memory_versions
    (project,entry,version,base,merge_target,text,key,kind,sources,note,origin) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)

  function reference(project, source) {
    if (!Number.isSafeInteger(source?.id)) return false
    if (source.kind === 'run') return runReference.get(project, source.id)
    if (source.kind === 'todo') return todoReference.get(project, source.id)
    return false
  }
  function references(project, input) {
    if (!Array.isArray(input) || input.length > 12 || input.some(source => !reference(project, source))) {
      throw Error('请使用本项目有效的运行或待办编号作为来源。')
    }
    return [...new Map(input.map(({ kind, id }) => [kind + id, { kind, id }])).values()]
  }
  function textValue(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 1600) throw Error('记忆内容不能为空或超过 1600 字符。')
    return text
  }
  function get(project, id, expected) {
    const item = one.get(project, Number(id))
    if (!item || expected && item.status !== expected) throw Error('找不到此状态的项目记忆。')
    return item
  }
  function draft(project, input) {
    if (input.origin && db.prepare('SELECT id FROM project_memory_versions WHERE project = ? AND origin = ?').get(project, input.origin)) return false
    const base = input.base == null ? null : get(project, input.base, 'active')
    const merge = input.merge == null ? null : get(project, input.merge, 'active')
    if (merge && (!base || merge.id === base.id)) throw Error('请选择两条不同的生效记忆。')
    const text = textValue(input.text)
    const key = normalize(text)
    const kind = input.kind || base?.kind || 'note'
    if (!types.has(kind)) throw Error('未知的记忆类型。')
    const added = references(project, input.sources ?? [])
    const inherited = [base, merge].filter(Boolean).flatMap(row => JSON.parse(row.sources)).filter(source => reference(project, source))
    const sources = references(project, [...new Map([...added, ...inherited].map(source => [source.kind + source.id, source])).values()])
    if (kind !== 'note' && !sources.length) throw Error('经验条目需要关联至少一条项目证据。')
    if (!base && db.prepare("SELECT id FROM project_memory_versions WHERE project = ? AND key = ? AND status IN ('active','candidate','deleted')").get(project, key)) return false
    const entry = base?.entry || randomUUID()
    insert.run(project, entry, next.get(project, entry).version, base?.id ?? null, merge?.id ?? null,
      text, key, kind, JSON.stringify(sources), String(input.note || '').slice(0, 500), input.origin ?? null)
    return true
  }

  function list(project) {
    return all.all(project).map(({ key, sources, ...row }) => ({ ...row, text: row.status === 'deleted' ? '' : row.text, sources: JSON.parse(sources) }))
  }

  function update(project, data) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (data.action === 'create' || data.action === 'revise' || data.action === 'merge') {
        const base = data.action === 'create' ? null : get(project, data.id, 'active')
        if (!draft(project, { text: data.text, kind: data.kind, base: base?.id,
          merge: data.action === 'merge' ? data.target : undefined,
          sources: data.sources })) throw Error('已有相同的记忆。')
      } else if (data.action === 'edit') {
        const row = get(project, data.id, 'candidate')
        const text = textValue(data.text)
        const sources = data.sources == null ? JSON.parse(row.sources) : references(project, data.sources)
        if (row.origin && JSON.stringify(sources) !== row.sources) throw Error('自动候选的证据来源不能更改。')
        db.prepare('UPDATE project_memory_versions SET text = ?, key = ?, sources = ? WHERE project = ? AND id = ?')
          .run(text, normalize(text), JSON.stringify(sources), project, row.id)
      } else if (data.action === 'accept') {
        const row = get(project, data.id, 'candidate')
        references(project, JSON.parse(row.sources))
        if (row.origin?.startsWith('review:') && get(project, row.base, 'active').key === row.key) {
          throw Error('请先编辑复核候选，说明适用范围或修正内容。')
        }
        for (const old of [row.base, row.merge_target].filter(Boolean)) {
          get(project, old, 'active')
          change.run('superseded', project, old)
        }
        if (current.all(project).some(item => item.key === row.key)) throw Error('已有相同的生效记忆，请使用合并。')
        db.prepare("UPDATE project_memory_versions SET status = 'active', effective = CURRENT_TIMESTAMP WHERE project = ? AND id = ?")
          .run(project, row.id)
      } else if (data.action === 'reject') {
        change.run('rejected', project, get(project, data.id, 'candidate').id)
      } else if (data.action === 'delete') {
        const row = get(project, data.id, 'active')
        db.prepare("UPDATE project_memory_versions SET status = 'deleted', ended = CURRENT_TIMESTAMP WHERE project = ? AND entry = ?")
          .run(project, row.entry)
      } else {
        throw Error('无效的项目记忆操作。')
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return list(project)
  }

  function recall(project, query) {
    const text = normalize(query)
    if (!text) return []
    const terms = [...new Set([...words.segment(text)].filter(part =>
      part.isWordLike && part.segment.length >= 2 && !significant.has(part.segment)).map(part => part.segment))]
    return current.all(project).filter(row => JSON.parse(row.sources).every(source => reference(project, source))).map(row => ({
      row, score: row.key.includes(text) ? 20 : terms.filter(term => row.key.includes(term)).length,
    })).filter(item => item.score).sort((a, b) => b.score - a.score || b.row.id - a.row.id).slice(0, 5)
      .map(({ row }) => ({ kind: 'memory', id: row.id, version: row.version, title: row.text, sources: JSON.parse(row.sources) }))
  }

  function scrub(project, entries) {
    const active = new Set(current.all(project).map(row => row.key))
    const hidden = [...new Set(retired.all(project).filter(row => !active.has(row.key)).map(row => row.key))]
      .sort((a, b) => b.length - a.length)
    if (!hidden.length) return entries
    const clean = value => {
      if (typeof value === 'string') {
        for (const fact of hidden) value = hideRetiredText(value, fact)
        return value
      }
      if (Array.isArray(value)) return value.map(clean)
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, clean(part)]))
      return value
    }
    return clean(entries)
  }
  function revision(project) {
    const active = current.all(project).map(row => row.id)
    const hidden = retired.all(project).map(row => row.id)
    return active.length || hidden.length ? createHash('sha256').update(JSON.stringify([active, hidden])).digest('hex') : ''
  }

  return { draft, list, update, recall, scrub, reference, revision }
}
