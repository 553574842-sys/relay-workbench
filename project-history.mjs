import { createHash } from 'node:crypto'

const historyLimit = 12
const uncompressed = 6
const statusText = { done: '已完成', failed: '失败', interrupted: '已停止' }

// Filter only the copy sent to the model. If an edited summary cannot be split
// reliably at the original run boundaries, keep the whole thing in history only.
export function currentSummaries(summaries, stale) {
  return summaries.flatMap(item => {
    const runs = item.runs.filter(id => !stale(id))
    if (runs.length === item.runs.length) return [item]
    if (!runs.length) return []
    const blocks = item.summary.split(/\n\n(?=#\d+ \S+ · [^\n]+\n)/)
    if (blocks.length !== item.runs.length || blocks.some((text, i) => !text.startsWith('#' + item.runs[i] + ' '))) return []
    const summary = blocks.filter((_, i) => !stale(item.runs[i])).join('\n\n')
    return [{ ...item, runs, summary }]
  })
}

export function createProjectHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_summaries (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      last_run INTEGER NOT NULL REFERENCES runs(id), sources TEXT NOT NULL, summary TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS history_summaries_by_project ON history_summaries(project, id);
    CREATE TABLE IF NOT EXISTS history_pins (
      project INTEGER PRIMARY KEY REFERENCES projects(id), decisions TEXT NOT NULL, files TEXT NOT NULL
    );
  `)

  const pins = db.prepare('SELECT decisions, files FROM history_pins WHERE project = ?')
  const readSummaries = db.prepare('SELECT id, last_run, sources, summary FROM history_summaries WHERE project = ? ORDER BY id DESC')
  const uncovered = db.prepare(`
    SELECT r.id, r.agent, r.status, substr(r.task, 1, 280) AS task,
      substr(coalesce(json_extract(rr.report, '$.summary'), r.output), 1, 380) AS summary,
      substr(r.error, 1, 180) AS error
    FROM runs r LEFT JOIN run_reports rr ON rr.run = r.id
    WHERE r.project = ? AND r.status != 'running' AND r.id >
      (SELECT coalesce(max(last_run), 0) FROM history_summaries WHERE project = ?)
    ORDER BY r.id LIMIT ?
  `)

  function summarize(project, automatic) {
    let rows = uncovered.all(project, project, automatic ? historyLimit + 1 : historyLimit)
    if (automatic) {
      if (rows.length <= historyLimit) return
      rows = rows.slice(0, rows.length - uncompressed)
    }
    if (!rows.length) return
    const summary = rows.map(row => {
      const outcome = row.error || row.summary
      return `#${row.id} ${row.agent} · ${statusText[row.status]}\n${row.task}${outcome ? `\n${outcome}` : ''}`
    }).join('\n\n').slice(0, 10000)
    db.prepare('INSERT INTO history_summaries (project, last_run, sources, summary) VALUES (?, ?, ?, ?)')
      .run(project, rows.at(-1).id, JSON.stringify(rows.map(row => row.id)), summary)
  }

  function history(project) {
    const inContext = new Set(snapshot(project).context?.projectHistory.summaries.map(item => item.id))
    return {
      summaries: readSummaries.all(project).map(({ sources, ...row }) => ({
        ...row, sources: JSON.parse(sources), inContext: inContext.has(row.id),
      })),
      pins: pins.get(project) || { decisions: '', files: '' },
      uncovered: Boolean(uncovered.get(project, project, 1)),
    }
  }

  function snapshot(project) {
    let budget = 12000
    const summaries = []
    for (const { id, sources, summary } of readSummaries.iterate(project)) {
      if (summary.length > budget) break
      summaries.unshift({ id, runs: JSON.parse(sources), summary })
      budget -= summary.length
    }
    const pinned = pins.get(project)
    const context = summaries.length || pinned?.decisions || pinned?.files
      ? { projectHistory: { summaries, ...(pinned && { pinned }) } }
      : null
    return { context, version: context ? createHash('sha256').update(JSON.stringify(context)).digest('hex') : '' }
  }

  function update(project, data) {
    if (data.action === 'summarize') {
      summarize(project, false)
    } else if (data.action === 'edit') {
      const summary = data.summary
      if (typeof summary !== 'string' || !summary.trim() || summary.length > 10000) throw new Error('摘要不能为空或超过 10000 字符。')
      if (!db.prepare('UPDATE history_summaries SET summary = ? WHERE id = ? AND project = ?').run(summary, Number(data.id), project).changes) {
        throw new Error('找不到这段项目摘要。')
      }
    } else if (data.action === 'pin') {
      if ([data.decisions, data.files].some(text => typeof text !== 'string' || text.length > 4000)) throw new Error('每组固定内容最多 4000 字符。')
      db.prepare(`
        INSERT INTO history_pins VALUES (?, ?, ?)
        ON CONFLICT(project) DO UPDATE SET decisions = excluded.decisions, files = excluded.files
      `).run(project, data.decisions, data.files)
    } else {
      throw new Error('无效的历史操作。')
    }
    return history(project)
  }

  return { history, snapshot, summarize, update }
}
