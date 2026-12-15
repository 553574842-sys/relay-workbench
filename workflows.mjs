import { compileCanvas } from './workflow-graph.mjs'
import { recordedTest } from './project-tests.mjs'

function branching(steps, input) {
  if (input == null) return steps
  if (!Array.isArray(input) || input.length !== steps.length) throw Error('请为当前所有步骤设置分支。')
  const reachable = new Set([0])
  return steps.map((step, index) => {
    const route = input[index]
    if (!route || !reachable.has(index)) throw Error(`第 ${index + 1} 棒无法从首棒到达。`)
    const { pass, fail } = route
    const mode = index === 0 ? step.mode : route.mode ?? 'review'
    if (!['review', 'write'].includes(mode)) throw Error('分支步骤权限无效。')
    for (const target of [pass, fail]) {
      if (target === null) continue
      if (!Number.isInteger(target) || target <= index || target >= steps.length) throw Error('分支只能前往后续步骤或结束。')
      reachable.add(target)
    }
    if (fail !== null && !['dsh', 'antigravity'].includes(step.agent)) throw Error('测试失败分支需要由 DSH 或 Antigravity 运行测试。')
    return { ...step, mode, route: { pass, fail, mode } }
  })
}

export function createWorkflows(db, prepareSteps) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflows (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL, message TEXT NOT NULL, mode TEXT NOT NULL, human INTEGER NOT NULL, isolated INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS workflows_by_project ON workflows(project, id);
    CREATE TABLE IF NOT EXISTS workflow_routes (
      workflow INTEGER PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE, routes TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_canvases (
      workflow INTEGER PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE, graph TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relay_batches (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      steps TEXT NOT NULL, name TEXT, human INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'running'
    );
    CREATE TABLE IF NOT EXISTS relay_members (
      run INTEGER PRIMARY KEY REFERENCES runs(id), batch INTEGER NOT NULL REFERENCES relay_batches(id),
      stage INTEGER NOT NULL, attempt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_members_by_batch ON relay_members(batch, attempt, stage);
    CREATE TABLE IF NOT EXISTS relay_checkpoints (
      batch INTEGER PRIMARY KEY REFERENCES relay_batches(id), setup TEXT NOT NULL, cursor TEXT,
      issued INTEGER REFERENCES runs(id), stopped INTEGER REFERENCES runs(id)
    );
    CREATE TABLE IF NOT EXISTS relay_test_failures (
      run INTEGER PRIMARY KEY REFERENCES runs(id), detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relay_git_reviews (
      batch INTEGER PRIMARY KEY REFERENCES relay_batches(id), summary TEXT NOT NULL, patch BLOB NOT NULL,
      applying INTEGER NOT NULL DEFAULT 0
    );
  `)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('workflows') WHERE name='isolated'").get()) {
    db.exec('ALTER TABLE workflows ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0')
  }

  const workflowRows = `SELECT w.*, r.routes, c.graph FROM workflows w
    LEFT JOIN workflow_routes r ON r.workflow = w.id
    LEFT JOIN workflow_canvases c ON c.workflow = w.id`
  const all = db.prepare(workflowRows + ' WHERE w.project = ? ORDER BY w.id DESC')
  const one = db.prepare(workflowRows + ' WHERE w.id = ? AND w.project = ?')
  const writeRoutes = db.prepare('INSERT INTO workflow_routes VALUES (?, ?) ON CONFLICT(workflow) DO UPDATE SET routes = excluded.routes')
  const removeRoutes = db.prepare('DELETE FROM workflow_routes WHERE workflow = ?')
  const writeCanvas = db.prepare('INSERT INTO workflow_canvases VALUES (?, ?) ON CONFLICT(workflow) DO UPDATE SET graph = excluded.graph')
  const removeCanvas = db.prepare('DELETE FROM workflow_canvases WHERE workflow = ?')
  const batchState = db.prepare(`
    SELECT b.id, b.steps, b.name, b.human, b.status, min(m.run) AS first, max(m.run) AS last, max(m.attempt) AS attempt,
      json_type(c.setup, '$.workspace') = 'object' AS isolated, json_extract(c.setup, '$.parallel') AS parallel,
      json_extract(c.setup, '$.delegation') AS delegation, json_extract(g.summary, '$.error') AS reviewError
    FROM relay_batches b LEFT JOIN relay_members m ON m.batch = b.id
    LEFT JOIN relay_checkpoints c ON c.batch = b.id LEFT JOIN relay_git_reviews g ON g.batch = b.id
    WHERE b.project = ? GROUP BY b.id HAVING max(m.run) >= ? OR b.status IN ('waiting','paused','running')
    ORDER BY b.id
  `)
  const members = db.prepare(`
    SELECT m.run AS id, m.stage, r.status FROM relay_members m JOIN runs r ON r.id = m.run
    WHERE m.batch = ? AND m.attempt = ? ORDER BY m.run
  `)
  const checkpoint = db.prepare(`
    SELECT b.*, c.setup, c.cursor, c.issued, c.stopped FROM relay_batches b JOIN relay_checkpoints c ON c.batch=b.id
    WHERE b.id=? AND b.project=?
  `)
  const saveCheckpoint = db.prepare('UPDATE relay_checkpoints SET cursor=?, issued=NULL, stopped=? WHERE batch=? AND issued=?')

  function list(project) {
    return all.all(project).map(({ routes, graph, ...row }) => {
      if (graph) {
        const { canvas, steps } = compileCanvas(JSON.parse(graph))
        return { ...row, canvas, steps }
      }
      return { ...row, steps: prepareSteps(row), ...(routes && { routes: JSON.parse(routes) }) }
    })
  }

  function save(project, data) {
    const { name, human } = data
    const compiled = data.canvas == null ? null : compileCanvas(data.canvas)
    const { message, mode } = compiled ?? data
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) throw new Error('分工名称不能为空或超过 100 字符。')
    if (!['write', 'review'].includes(mode) || typeof human !== 'boolean') throw new Error('无效的分工设置。')
    const steps = compiled?.steps ?? prepareSteps({ message, mode })
    if (steps.length < 2 && steps[0]?.agent!=='localtest' && !compiled?.canvas.inputs) throw new Error('保存的分工需要至少两个 Agent 步骤。')
    const saved = data.id == null ? null : one.get(Number(data.id), project)
    if (data.id != null && !saved) throw Error('找不到这套分工。')
    if (data.isolated !== undefined && typeof data.isolated !== 'boolean') throw Error('无效的独立工作区设置。')
    const isolated = data.isolated ?? Boolean(saved?.isolated)
    if (compiled?.canvas.parallel && !isolated) throw Error('并行审查需要在独立 Git 工作区运行。')
    const routes = compiled ? null : data.routes === undefined && saved?.routes ? JSON.parse(saved.routes) : data.routes
    const graph = branching(steps, routes)
    db.exec('BEGIN IMMEDIATE')
    try {
      const id = saved?.id ?? db.prepare('INSERT INTO workflows (project, name, message, mode, human, isolated) VALUES (?, ?, ?, ?, ?, ?)')
        .run(project, name.trim(), message.trim(), mode, Number(human || isolated), Number(isolated)).lastInsertRowid
      if (saved) db.prepare('UPDATE workflows SET name = ?, message = ?, mode = ?, human = ?, isolated = ? WHERE id = ? AND project = ?')
        .run(name.trim(), message.trim(), mode, Number(human || isolated), Number(isolated), id, project)
      if (routes) writeRoutes.run(id, JSON.stringify(graph.map(step => step.route)))
      else removeRoutes.run(id)
      if (compiled) writeCanvas.run(id, JSON.stringify(compiled.canvas))
      else removeCanvas.run(id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return list(project)
  }

  function remove(project, id) {
    if (!db.prepare('DELETE FROM workflows WHERE id = ? AND project = ?').run(Number(id), project).changes) throw new Error('找不到这套分工。')
    return list(project)
  }

  function workflow(project, id) {
    const row = one.get(Number(id), project)
    if (!row) throw new Error('找不到这套分工。')
    const compiled = row.graph && compileCanvas(JSON.parse(row.graph))
    const steps = compiled ? compiled.steps : branching(prepareSteps(row), row.routes && JSON.parse(row.routes))
    return { steps, name: row.name, human: Boolean(row.human), isolated: Boolean(row.isolated),
      parallel: Boolean(compiled?.canvas.parallel), canvas: compiled?.canvas }
  }

  function begin(project, steps, template, setup, cursor) {
    const id = db.prepare('INSERT INTO relay_batches (project, steps, name, human) VALUES (?, ?, ?, ?)')
      .run(project, JSON.stringify(steps), template?.name ?? null, Number(Boolean(template?.human))).lastInsertRowid
    db.prepare('INSERT INTO relay_checkpoints(batch,setup,cursor) VALUES(?,?,?)').run(id, JSON.stringify(setup), JSON.stringify(cursor))
    return id
  }

  function add(id, run, stage, attempt) {
    const claimed = db.prepare("UPDATE relay_checkpoints SET issued=?, stopped=NULL, cursor=json_remove(cursor,'$.blocked') WHERE batch=? AND issued IS NULL AND cursor IS NOT NULL")
      .run(run, id)
    if (!claimed.changes) throw Error('这一棒已启动或已经结束。')
    db.prepare('INSERT INTO relay_members VALUES (?, ?, ?, ?)').run(run, id, stage, attempt)
  }

  function addParallel(id, run, stage, attempt) {
    db.prepare("UPDATE relay_checkpoints SET cursor=json_remove(cursor, ?) WHERE batch=?")
      .run('$.reviewBlocks."' + stage + '"', id)
    db.prepare('INSERT INTO relay_members VALUES (?, ?, ?, ?)').run(run, id, stage, attempt)
  }

  function recordParallelBlock(batch, stage, reason) {
    db.prepare('UPDATE relay_checkpoints SET cursor=json_set(cursor, ?, json(?)) WHERE batch=?')
      .run('$.reviewBlocks."' + stage + '"', JSON.stringify(reason), batch)
  }

  function latestParallelRuns(batch, attempt) {
    return new Map(db.prepare(`
      SELECT m.stage, m.run, r.agent, r.status, rc.tests, rc.error_code, f.run IS NOT NULL AS test_failed FROM relay_members m
      JOIN runs r ON r.id=m.run LEFT JOIN run_connections rc ON rc.run=m.run
      LEFT JOIN relay_test_failures f ON f.run=m.run
      WHERE m.batch=? AND m.attempt=? ORDER BY m.run
    `).all(batch, attempt).map(row => [row.stage, row]))
  }

  function getCheckpoint(project, id) {
    const row = checkpoint.get(Number(id), project)
    if (!row) throw Error('找不到这条接力的可恢复记录。')
    return { ...row, steps: JSON.parse(row.steps), setup: JSON.parse(row.setup), cursor: row.cursor ? JSON.parse(row.cursor) : null }
  }

  function recordTestFailure(run, failure) {
    db.prepare('INSERT INTO relay_test_failures VALUES(?,?)').run(run, JSON.stringify(failure))
  }

  function complete(batch, run, next, failure) {
    if (failure) recordTestFailure(run, failure)
    const changed = saveCheckpoint.run(next.status ? null : JSON.stringify(next), null, batch, run)
    if (!changed.changes) throw Error('接力执行位置已改变。')
  }

  function pause(batch, run, cursor, blocked) {
    if (!saveCheckpoint.run(JSON.stringify({ ...cursor, blocked }), run, batch, run).changes) throw Error('接力执行位置已改变。')
    finish(batch, 'paused')
  }

  function legacyQuotaRuns() {
    return db.prepare(`
      SELECT b.id AS batch, m.stage, m.run, r.task, r.output, r.created, rc.route
      FROM relay_batches b JOIN relay_checkpoints c ON c.batch = b.id
      JOIN relay_members m ON m.batch = b.id AND m.run = (SELECT max(run) FROM relay_members WHERE batch = b.id)
      JOIN runs r ON r.id = m.run JOIN run_connections rc ON rc.run = r.id
      WHERE b.status = 'failed' AND c.cursor IS NULL AND c.issued IS NULL AND m.attempt = 0
        AND r.status = 'failed' AND rc.error_code IN ('rate','quota')
        AND NOT EXISTS (SELECT 1 FROM relay_members prior JOIN relay_test_failures f ON f.run = prior.run WHERE prior.batch = b.id)
    `).all()
  }

  function restoreQuota(row, blocked) {
    const cursor = { stage: row.stage, attempt: 0, task: row.task, blocked: { ...blocked, restored: true } }
    db.prepare('UPDATE relay_checkpoints SET cursor=?, stopped=? WHERE batch=? AND cursor IS NULL AND issued IS NULL')
      .run(JSON.stringify(cursor), row.run, row.batch)
    db.prepare("UPDATE relay_batches SET status='paused' WHERE id=? AND status='failed'").run(row.batch)
  }

  function resume(project, id) {
    const changed = db.prepare("UPDATE relay_batches SET status='running' WHERE project=? AND id=? AND status='paused'").run(project, id)
    if (!changed.changes) throw Error('接力已恢复或已结束。')
  }

  function finish(id, status) {
    db.prepare("UPDATE relay_batches SET status = ? WHERE id = ? AND status = 'running'").run(status, id)
  }

  function finishParallel(batch, status, cursor = null, stopped = null) {
    db.prepare('UPDATE relay_checkpoints SET cursor=?, stopped=? WHERE batch=? AND issued IS NULL')
      .run(cursor ? JSON.stringify(cursor) : null, stopped, batch)
    finish(batch, status)
  }

  function decide(project, id, accepted) {
    if (typeof accepted !== 'boolean') throw new Error('请选择确认结果。')
    const status = accepted ? 'confirmed' : 'rejected'
    if (!db.prepare("UPDATE relay_batches SET status = ? WHERE id = ? AND project = ? AND status = 'waiting'")
      .run(status, Number(id), project).changes) throw new Error('这次人工确认已处理或不存在。')
  }

  function isolatedWorkspace(project, id) {
    const row = checkpoint.get(Number(id), project)
    return row && JSON.parse(row.setup).workspace
  }

  function saveGitReview(batch, review, replace = false) {
    const { patch = Buffer.alloc(0), ...summary } = review
    const update = replace ? ' ON CONFLICT(batch) DO UPDATE SET summary=excluded.summary, patch=excluded.patch WHERE applying=0' : ''
    const result = db.prepare('INSERT INTO relay_git_reviews (batch,summary,patch) VALUES (?,?,coalesce(?,zeroblob(0)))' + update)
      .run(batch, JSON.stringify(summary), patch)
    if (!result.changes) throw Error('审阅补丁正在应用，无法更新。')
  }

  function gitReview(batch, includePatch = false) {
    const row = db.prepare('SELECT summary, applying' + (includePatch ? ', patch' : '') + ' FROM relay_git_reviews WHERE batch=?').get(batch)
    if (!row) throw Error('这条接力还没有可审阅的 Git 补丁。')
    const summary = JSON.parse(row.summary)
    if (summary.error) throw Error(summary.error)
    return { ...summary, applying: Boolean(row.applying), ...(includePatch && { patch: row.patch }) }
  }

  function setApplying(batch, applying) {
    db.prepare('UPDATE relay_git_reviews SET applying=? WHERE batch=?').run(Number(applying), batch)
  }

  // Keep the exact annotated patch readable, but never offer two applicable
  // versions of the same review. Called in the transaction creating the child.
  function linkRevision(project, batch, token, child, notes) {
    const held = db.prepare("UPDATE relay_batches SET status='revised' WHERE project=? AND id=? AND status='waiting'")
      .run(project, batch)
    const linked = db.prepare(`UPDATE relay_git_reviews SET summary=json_set(summary,'$.revision',json(?))
      WHERE batch=? AND applying=0 AND json_extract(summary,'$.token')=?`)
      .run(JSON.stringify({ child, notes }), batch, token)
    if (!held.changes || !linked.changes) throw Error('审阅状态已变化，请重新打开。')
  }

  function reviewRuns(batch) {
    return db.prepare(`
      SELECT r.id,r.agent,rr.report,rc.tests FROM relay_members m JOIN runs r ON r.id=m.run
      LEFT JOIN run_reports rr ON rr.run=r.id LEFT JOIN run_connections rc ON rc.run=r.id
      WHERE m.batch=? AND r.status='done' AND m.attempt=(SELECT max(attempt) FROM relay_members WHERE batch=m.batch)
      ORDER BY m.stage,m.run
    `).all(batch).map(row => {
      const report = row.report && JSON.parse(row.report)
      return { id: row.id, agent: row.agent, tests: row.tests, evidence: report?.verification, workspace: report?.reviewWorkspace, position:report?.position,
        deferredTodos: report?.deferredTodos || [] }
    })
  }

  function pausedStep(relay) {
    if (relay.status !== 'paused' || !relay.cursor) return
    const { stage, attempt, blocked } = relay.cursor
    return { stage, attempt, stopped: relay.stopped, mode: relay.steps[stage].mode,
      ...(relay.setup.program && {program:true, token:relay.cursor.token,gate:relay.cursor.gate}),
      ...(blocked && { blocked: { code: blocked.code, message: blocked.message, resetAt: blocked.resetAt } }) }
  }

  function rounds(project, id) {
    const relay = getCheckpoint(project, id)
    const records = db.prepare(`
      SELECT m.stage, m.attempt, r.id, r.agent, r.task, r.mode, r.status, r.error, rr.report, rc.tests, f.detail
      FROM relay_members m JOIN runs r ON r.id=m.run
      LEFT JOIN run_reports rr ON rr.run=r.id
      LEFT JOIN run_connections rc ON rc.run=r.id
      LEFT JOIN relay_test_failures f ON f.run=m.run
      WHERE m.batch=? ORDER BY m.attempt,m.stage,m.run
    `).all(relay.id)
    const byAttempt = new Map()
    for (const { attempt, report, detail, ...run } of records) {
      const saved = report && JSON.parse(report)
      if (!byAttempt.has(attempt)) byAttempt.set(attempt, { runs: [], trees: new Set() })
      const round = byAttempt.get(attempt)
      const tree = saved?.reviewWorkspace?.tree || saved?.reviewTree
      if (tree) round.trees.add(tree)
      const test = recordedTest(saved, run.tests, detail && JSON.parse(detail))
      round.runs.push({ ...run, ...(saved?.browser && {browser:saved.browser}), ...(saved?.flowNode && {flowNode:saved.flowNode}), ...(saved?.localTest && {localTest:saved.localTest}), ...(relay.setup.delegation && {summary:saved?.summary,files:saved?.files,remaining:saved?.remaining}), test, evidence: test ? undefined : saved?.verification })
    }
    return {
      id: relay.id, name: relay.name, status: relay.status, human: Boolean(relay.human),
      delegation:relay.setup.delegation, program:Boolean(relay.setup.program),
      isolated: Boolean(relay.setup.workspace), parallel: Boolean(relay.setup.parallel), steps: relay.steps,
      resume: pausedStep(relay),
      rounds: Array.from(byAttempt, ([attempt, { runs, trees }]) => ({
        attempt, runs, tree: trees.size === 1 ? [...trees][0] : null, snapshotMismatch: trees.size > 1,
      })),
    }
  }

  function relays(project, runs) {
    const live = new Map(runs.map(run => [run.id, run]))
    return batchState.all(project, runs[0]?.id ?? 0).map(({ steps, delegation, ...batch }) => {
      const active = new Map(members.all(batch.id, batch.attempt).map(row => [row.stage, row]))
      const paused = batch.status === 'paused' && getCheckpoint(project, batch.id)
      return {
        ...batch,
        ...(delegation && {delegation:JSON.parse(delegation)}),
        resume: paused ? pausedStep(paused) : undefined,
        steps: JSON.parse(steps).map((step, index) => {
          const run = active.get(index)
          const detail = live.get(run?.id)
          return {
            agent: step.agent, task: step.task, mode: step.mode, route: step.route, run: run?.id,
            ...(step.suite && {suite:step.suite}), ...(step.op && {op:step.op}),
            status: run ? detail?.approval ? 'approval' : detail?.stopping ? 'stopping' : detail?.awaitingGrokBot ? 'waiting_external' : run.status
              : batch.status === 'running' || paused?.cursor?.stage === index ? 'queued' : 'skipped',
            progress: detail?.status === 'running' && !detail.approval ? detail.progress : undefined,
          }
        }),
      }
    })
  }

  const inProgress = db.prepare("SELECT 1 FROM relay_batches WHERE project=? AND status='running'")
  const history = db.prepare(`SELECT m.run, f.detail FROM relay_members m JOIN runs r ON r.id=m.run
    LEFT JOIN relay_test_failures f ON f.run=m.run WHERE m.batch=? AND r.status IN ('done','failed') ORDER BY m.run`)
  return { list, save, remove, workflow, begin, add, finish, decide, relays, rounds, getCheckpoint, complete, resume, pause, restoreQuota,
    isolatedWorkspace, saveGitReview, gitReview, setApplying, linkRevision, reviewRuns, addParallel, recordTestFailure, recordParallelBlock, latestParallelRuns, finishParallel,
    legacyQuotaRuns,
    history: id => history.all(id),
    busy: project => inProgress.get(project),
    interrupt() {
      db.exec(`
        UPDATE relay_checkpoints SET stopped=coalesce(issued, stopped), issued=NULL WHERE cursor IS NOT NULL
          AND batch IN (SELECT id FROM relay_batches WHERE status='running');
        UPDATE relay_batches SET status=CASE WHEN id IN (SELECT batch FROM relay_checkpoints WHERE cursor IS NOT NULL)
          THEN 'paused' ELSE 'interrupted' END WHERE status='running';
      `)
    },
  }
}
