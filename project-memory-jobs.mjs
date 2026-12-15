const labels = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH', antigravity: 'Antigravity' }
const source = id => ({ kind: 'run', id })

export function createMemoryJobs(db, memory, isBusy, changed, idleMs = 750) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_memory_jobs (
      project INTEGER NOT NULL REFERENCES projects(id), kind TEXT NOT NULL, subject INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', error TEXT, PRIMARY KEY(project,kind,subject)
    );
    CREATE TABLE IF NOT EXISTS run_memory_usage (
      run INTEGER NOT NULL REFERENCES runs(id), memory INTEGER NOT NULL REFERENCES project_memory_versions(id),
      PRIMARY KEY(run,memory)
    );
  `)
  const enqueue = db.prepare('INSERT OR IGNORE INTO project_memory_jobs (project,kind,subject) VALUES (?,?,?)')
  const pending = db.prepare("SELECT project,kind,subject FROM project_memory_jobs WHERE status = 'pending' ORDER BY rowid")
  const done = db.prepare('UPDATE project_memory_jobs SET status = ?, error = ? WHERE project = ? AND kind = ? AND subject = ?')
  const eligible = db.prepare("SELECT id FROM relay_batches WHERE project = ? AND status IN ('done','waiting','confirmed') ORDER BY id DESC")
  const heard = db.prepare('INSERT OR IGNORE INTO run_memory_usage VALUES (?,?)')
  const members = db.prepare(`
    SELECT r.id,r.agent,r.status,r.handoff,m.stage,m.attempt,c.tests,p.report FROM relay_members m
    JOIN runs r ON r.id = m.run LEFT JOIN run_connections c ON c.run = r.id LEFT JOIN run_reports p ON p.run = r.id
    WHERE m.batch = ? AND r.project = ? ORDER BY m.attempt,m.stage
  `)
  const usedOnFailure = db.prepare(`
    SELECT DISTINCT u.memory FROM run_memory_usage u JOIN runs r ON r.id = u.run
    LEFT JOIN relay_members used ON used.run = u.run LEFT JOIN relay_members failure ON failure.run = ?
    WHERE r.project = ? AND (u.run = ? OR
      (used.batch = failure.batch AND used.attempt = failure.attempt AND used.stage = 0 AND r.mode = 'write'
        AND EXISTS(SELECT 1 FROM run_connections c WHERE c.run = failure.run AND c.tests = 'failed')))
  `)
  const reportOf = row => JSON.parse(row?.report || '{}')
  let timer, closed = false

  function prepareRelay(project, batch) {
    if (!db.prepare("SELECT id FROM relay_batches WHERE project = ? AND id = ? AND status IN ('done','waiting','confirmed')").get(project, batch)) return
    const runs = members.all(batch, project)
    const last = runs.at(-1)
    const final = runs.filter(row => row.attempt === last?.attempt)
    const dsh = final.find(row => row.agent === 'dsh' && row.tests === 'passed')
    const agy = final.find(row => row.agent === 'antigravity' && row.tests === 'passed')
    if (!dsh || !agy || final.some(row => row.status !== 'done')) return
    const steps = final.map(row => `${labels[row.agent]} #${row.id}`).join(' → ')
    const proof = [dsh, agy].map(row => {
      const execution = (reportOf(row).verification || '').split('\n').slice(0, 2).join('，').slice(0, 200)
      return `${labels[row.agent]} #${row.id}：${execution}`
    }).join('\n')
    memory.draft(project, {
      kind: 'workflow', origin: `relay:${batch}:workflow`, sources: final.map(row => source(row.id)),
      text: `已验证的接力分工：${steps}。DSH 和 Antigravity 各自执行了完整测试。\n${proof}`,
      note: '根据工作台的运行记录整理。适用范围限于本次接力和对应测试配置。',
    })
    const repair = final.find(row => row.agent === 'codex' && row.stage === 0)
    const failure = runs.find(row => row.id === repair?.handoff && row.tests === 'failed' && row.attempt < repair.attempt)
    if (!failure) return
    const failed = (reportOf(failure).verification || '').slice(0, 300)
    const fix = (reportOf(repair).summary || '').slice(0, 420)
    if (!failed || !fix) return
    memory.draft(project, {
      kind: 'repair', origin: `relay:${batch}:repair`, sources: [failure, ...final].map(row => source(row.id)),
      text: `${labels[failure.agent]} #${failure.id} 的失败命令和用例：\n${failed}\nCodex #${repair.id} 的修复报告：${fix}\n独立复测结果：\n${proof}`,
      note: '失败、返工和复测来自同一批接力。修复描述引自 Codex，完整日志见证据链接。',
    })
    const deferred = final.filter(row => row.stage > failure.stage && !runs.some(previous =>
      previous.attempt === failure.attempt && previous.stage === row.stage))
    if (deferred.length) {
      memory.draft(project, {
        kind: 'efficiency', origin: `relay:${batch}:efficiency`, sources: [failure, repair, dsh, agy].map(row => source(row.id)),
        text: `测试失败后先返工，再执行后续验证。运行 #${failure.id} 未通过，本轮没有继续启动 ${deferred.map(row => labels[row.agent]).join('、')}，避免在已知失败的代码上执行 ${deferred.length} 道后续步骤。返工后 DSH #${dsh.id} 和 Antigravity #${agy.id} 均完成完整测试。`,
        note: '节省的步骤数来自接力阶段记录，未比较耗时。适用范围限于失败即返工的工作流。',
      })
    }
  }

  function prepareReview(project, run) {
    const used = new Set(usedOnFailure.all(run, project, run).map(row => row.memory))
    for (const row of memory.list(project)) {
      if (row.status !== 'active' || !used.has(row.id)) continue
      memory.draft(project, {
        base: row.id, origin: `review:${run}:${row.id}`, sources: [source(run)],
        text: row.text,
        note: `本条记忆被明确用于这次执行或本轮接力的修改，随后运行 #${run} 未通过。请核对原始证据与这次失败，修订适用范围、删除原条目或忽略候选。仅凭此次失败无法确认记忆是原因。`,
      })
    }
  }

  function wake() {
    if (closed || timer) return
    timer = setTimeout(() => {
      timer = undefined
      const jobs = pending.all()
      const job = jobs.find(item => !isBusy(item.project))
      if (job) {
        const { kind, project, subject } = job
        db.exec('BEGIN IMMEDIATE')
        try {
          if (kind === 'relay') prepareRelay(project, subject)
          else prepareReview(project, subject)
          done.run('done', null, project, kind, subject)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          done.run('failed', error.message.slice(0, 300), project, kind, subject)
          console.error('Project memory job:', error.message)
        }
        changed()
      }
      if (jobs.length > (job ? 1 : 0)) wake()
    }, idleMs)
    timer.unref()
  }

  function relay(project, batch) {
    enqueue.run(project, 'relay', batch)
    wake()
  }

  function backfill(project) {
    for (const row of eligible.iterate(project)) enqueue.run(project, 'relay', row.id)
    wake()
  }

  function record(project, run, retrieved, reported, needsReview) {
    if (Array.isArray(reported)) {
      for (const id of new Set(reported.slice(0, 5))) {
        if (retrieved.includes(id)) heard.run(run, id)
      }
    }
    if (needsReview && usedOnFailure.all(run, project, run).length) {
      enqueue.run(project, 'review', run)
      wake()
    }
  }

  const counts = db.prepare('SELECT status,count(*) AS count FROM project_memory_jobs WHERE project = ? GROUP BY status')
  const status = project => Object.fromEntries(counts.all(project).map(row => [row.status, row.count]))
  function close() {
    closed = true
    clearTimeout(timer)
    timer = undefined
  }
  return { wake, relay, backfill, record, status, close }
}
