const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const common = new Set('请 帮忙 找到 查找 找回 查询 检索 继续 任务 待办 结果 审查 审核 检查 核对 验证 执行 测试 记录 项目 工作台 文件 步骤 根据 之前 目前 相关 来源 证据 完成 需要 完整 旧的 上一步 使用 不要 说明 提供 报告 改动 实现 update review verify run test tests find search look show write read project todo task please use file'.split(' '))
const fold = value => String(value || '').normalize('NFC').toLowerCase().trim()

function queryParts(text) {
  const words = [...segmenter.segment(text)]
    .filter(word => word.isWordLike && word.segment.length >= 2 && !common.has(word.segment))
    .map(word => word.segment)
  const quoted = [...text.matchAll(/[「『“"]([^」』”"]{2,70})[」』”"]/gu)].map(match => match[1])
  return [...new Set([...quoted, ...words])].sort((a, b) => b.length - a.length).slice(0, 10)
}

function excerpt(body, terms) {
  const text = body.trim()
  if (text.length <= 420) return text
  const normalized = fold(text)
  const offset = terms.map(term => normalized.indexOf(term)).find(index => index >= 0) ?? 0
  const start = Math.max(0, Math.min(text.length - 420, offset - 75))
  return (start ? '…' : '') + text.slice(start, start + 420) + (start + 420 < text.length ? '…' : '')
}

export function createProjectSearch(db) {
  const ready = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'project_search_index'").get()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS runs_by_project ON runs(project, id);
      CREATE VIRTUAL TABLE IF NOT EXISTS project_search_index USING fts5(title, body, project UNINDEXED, tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS project_search_run_insert AFTER INSERT ON runs WHEN new.status != 'running' BEGIN
        INSERT INTO project_search_index(rowid, title, body, project) VALUES (new.id, new.task, new.error || char(10) || new.output, new.project);
      END;
      CREATE TRIGGER IF NOT EXISTS project_search_run_update AFTER UPDATE OF task, output, error, status ON runs BEGIN
        DELETE FROM project_search_index WHERE rowid = new.id;
        INSERT INTO project_search_index(rowid, title, body, project)
          SELECT new.id, new.task, new.error || char(10) || new.output, new.project WHERE new.status != 'running';
      END;
      CREATE TRIGGER IF NOT EXISTS project_search_run_delete AFTER DELETE ON runs BEGIN
        DELETE FROM project_search_index WHERE rowid = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS project_search_todo_insert AFTER INSERT ON todos WHEN new.state != 'deleted' BEGIN
        INSERT INTO project_search_index(rowid, title, body, project) VALUES (-new.id, new.title, new.evidence, new.project);
      END;
      CREATE TRIGGER IF NOT EXISTS project_search_todo_update AFTER UPDATE OF title, evidence, state ON todos BEGIN
        DELETE FROM project_search_index WHERE rowid = -new.id;
        INSERT INTO project_search_index(rowid, title, body, project)
          SELECT -new.id, new.title, new.evidence, new.project WHERE new.state != 'deleted';
      END;
      CREATE TRIGGER IF NOT EXISTS project_search_todo_delete AFTER DELETE ON todos BEGIN
        DELETE FROM project_search_index WHERE rowid = -old.id;
      END;
    `)
    if (!ready) db.exec(`
      INSERT INTO project_search_index(rowid, title, body, project)
        SELECT id, task, error || char(10) || output, project FROM runs WHERE status != 'running'
        UNION ALL SELECT -id, title, evidence, project FROM todos WHERE state != 'deleted';
    `)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const indexed = db.prepare(`
    SELECT rowid FROM project_search_index
    WHERE project = @project AND rowid * @direction > 0 AND project_search_index MATCH @terms
    ORDER BY rank LIMIT 48
  `)
  const shortRuns = db.prepare(`
    SELECT id FROM runs WHERE project = @project AND status != 'running' AND EXISTS (
      SELECT 1 FROM json_each(@terms) WHERE instr(lower(task), value) > 0
        OR @bodyTerm != '' AND (instr(output, @bodyTerm) > 0 OR instr(error, @bodyTerm) > 0
          OR length(@bodyTerm) = 2 AND (instr(lower(output), @bodyTerm) > 0 OR instr(lower(error), @bodyTerm) > 0))
    ) ORDER BY id DESC LIMIT 32
  `)
  const shortTodos = db.prepare(`
    SELECT -id AS id FROM todos WHERE project = @project AND state != 'deleted' AND EXISTS (
      SELECT 1 FROM json_each(@terms) WHERE instr(lower(title), value) > 0 OR instr(lower(evidence), value) > 0
    ) ORDER BY (state = 'open') DESC, id DESC LIMIT 32
  `)
  const read = db.prepare(`
    SELECT 'todo' AS kind, id, title, state AS status, source AS run, evidence AS body
    FROM todos WHERE project = @project AND state != 'deleted' AND -id IN (SELECT value FROM json_each(@ids))
    UNION ALL
    SELECT 'run', id, task, status, id, CASE WHEN error = '' THEN output ELSE error || char(10) || output END
    FROM runs WHERE project = @project AND status != 'running' AND id IN (SELECT value FROM json_each(@ids))
  `)
  const deleted = db.prepare("SELECT title, source FROM todos WHERE project = ? AND state = 'deleted'")

  return (project, text, { automatic = false, exclude = [], stale } = {}) => {
    const query = fold(text).slice(0, 400)
    if (!query) return []
    const terms = queryParts(query)
    if (!automatic && query.length <= 72 && /[\p{L}\p{N}]/u.test(query)) terms.unshift(query)
    if (!terms.length) return []
    const long = [...new Set(terms.filter(term => [...term].length >= 3))]
    const short = [...new Set(terms.filter(term => [...term].length < 3))]
    const ids = new Set()
    if (long.length) {
      const match = long.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR ')
      for (const direction of [-1, 1]) for (const row of indexed.all({ project, direction, terms: match })) ids.add(row.rowid)
    }
    if (short.length) {
      const params = { project, terms: JSON.stringify(short) }
      for (const row of shortTodos.all(params)) ids.add(row.id)
      const bodyTerm = !automatic && short.includes(query) ? query : ''
      for (const row of shortRuns.all({ ...params, bodyTerm })) ids.add(row.id)
    }
    if (!ids.size) return []
    const exclusions = new Set(exclude)
    const tombstones = automatic ? deleted.all(project).map(row => ({ title: fold(row.title), source: row.source })) : []
    const rows = read.all({ project, ids: JSON.stringify([...ids]) }).flatMap(row => {
      if (row.kind === 'run' && (exclusions.has(row.id) || stale?.(row.id))) return []
      const title = fold(row.title)
      const body = fold(row.body)
      if (row.kind === 'run' && tombstones.some(mark => row.id === mark.source || title.includes(mark.title) || body.includes(mark.title))) return []
      const score = [...new Set(terms)].reduce((total, term) => total + (title.includes(term) ? 3 : body.includes(term) ? 1 : 0), 0)
      return score ? [{ row, score, exact: title.includes(query) || body.includes(query),
        active: row.kind === 'todo' && row.status === 'open' }] : []
    }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || Number(b.active) - Number(a.active) || b.row.id - a.row.id)
    return rows.slice(0, automatic ? 5 : 20).map(({ row: { body, title, ...source } }) => ({
      ...source, title: title.slice(0, 450), excerpt: excerpt(body || '', [query, ...terms]),
    }))
  }
}
