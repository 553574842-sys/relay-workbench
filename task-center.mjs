import { redactConnectionText } from './agent-connections.mjs'

const order = ['waiting', 'running', 'paused', 'failed']
const title = value => redactConnectionText(value).split(/\r?\n/, 1)[0].trim().slice(0, 110)
const needsInput = live => live?.approval || live?.grokBot

// Only project the fields used by the inbox. Logs, prompts, connection data,
// report contents and patches stay in their project-scoped detail endpoints.
export function createTaskCenter(db, active, queue, recovery) {
  const paused = db.prepare("SELECT count(*) AS n FROM relay_batches b LEFT JOIN relay_checkpoints c ON c.batch=b.id WHERE b.status='paused' AND coalesce(json_type(c.cursor,'$.gate'),'')!='object'")
  const waiting = db.prepare("SELECT count(*) AS n FROM relay_batches b LEFT JOIN relay_checkpoints c ON c.batch=b.id WHERE b.status='waiting' OR (b.status='paused' AND json_type(c.cursor,'$.gate')='object')")
  const batches = db.prepare(`
    SELECT b.id, b.project, p.cwd, b.status, coalesce(nullif(b.name,''), substr(json_extract(b.steps,'$[0].task'),1,160)) title,
      json_type(c.setup,'$.workspace') = 'object' AS isolated,
      json_type(c.cursor,'$.gate')='object' AS gate, json_extract(c.cursor,'$.stage') AS stage, json_extract(c.cursor,'$.blocked.message') AS reason,
      (SELECT max(m.attempt) FROM relay_members m WHERE m.batch=b.id) AS attempt,
      (SELECT max(r.created) FROM relay_members m JOIN runs r ON r.id=m.run WHERE m.batch=b.id) AS created
    FROM relay_batches b JOIN projects p ON p.id=b.project
    LEFT JOIN relay_checkpoints c ON c.batch=b.id
    WHERE b.status IN ('waiting','running','paused','failed') ORDER BY b.id DESC`)
  const nodes = db.prepare(`
    SELECT m.stage, r.id, r.agent, r.status FROM relay_members m JOIN runs r ON r.id=m.run
    WHERE m.batch=? AND m.attempt=? AND m.run=(
      SELECT max(last.run) FROM relay_members last WHERE last.batch=m.batch AND last.attempt=m.attempt AND last.stage=m.stage
    ) ORDER BY r.id DESC`)
  const singles = db.prepare(`
    SELECT r.id, r.project, p.cwd, r.agent, r.status, substr(r.task,1,160) title, r.created
    FROM runs r JOIN projects p ON p.id=r.project
    WHERE r.status IN ('running','failed') AND NOT EXISTS (SELECT 1 FROM relay_members m WHERE m.run=r.id)
    ORDER BY r.id DESC`)
  const reports = db.prepare(`
    SELECT r.id, w.project, p.cwd, r.status, json_extract(w.config,'$.name') title,
      datetime(r.created / 1000,'unixepoch') created FROM report_runs r
    JOIN report_workflows w ON w.id=r.workflow JOIN projects p ON p.id=w.project
    WHERE r.status IN ('running','failed') ORDER BY r.id DESC`)

  function waitingCount() {
    const approvals = new Set()
    for (const [id, live] of active) {
      if (needsInput(live)) approvals.add(live.batch ? 'relay-' + live.batch : 'run-' + id)
    }
    return waiting.get().n + approvals.size
  }

  function list() {
    const items = []
    function add(kind, row, current = []) {
      const pending = current.find(run => needsInput(active.get(run.id)))
      const approval=row.gate && row.status==='paused'
      const status = pending || approval ? 'waiting' : row.status
      const target = pending || kind === 'run' ? 'run' : kind === 'report' ? 'report'
        : status === 'waiting' && row.isolated && !approval ? 'review' : 'canvas'
      const reason = pending ? (active.get(pending.id).approval ? '等待批准' : '等待导入回复')
        : approval ? row.reason==='等待导入图片'?row.reason:'等待人工审批' : status === 'paused' ? title(row.reason) : ''
      const scope = active.get(pending?.id)?.approval?.scope
      const action = pending ? active.get(pending.id).approval
        ? ({command:'批准命令',file:'批准文件改动',browser:'批准网页验收','test-cache':'批准测试缓存'})[scope] || '批准工具调用'
        : '导入回复'
        : approval ? reason==='等待导入图片'?'导入图片':'处理审批'
        : status==='waiting' ? target==='review'?'审阅改动':'确认结果'
        : status==='paused' ? '检查并续跑' : undefined
      items.push({ kind, action, id: row.id, project: row.project, cwd: row.cwd, title: title(row.title), created: row.created,
        status, target, reason, run: pending?.id, stage: row.stage ?? current[0]?.stage,
        agents: [...new Set(current.map(run => run.agent))] })
    }
    for (const row of batches.all()) {
      const latest = row.status === 'waiting' ? [] : nodes.all(row.id, row.attempt)
      const current = latest.filter(run => row.status === 'paused' ? run.stage === row.stage : run.status === row.status)
      if (row.status !== 'paused') row.stage = current[0]?.stage
      add('relay', row, current)
    }
    for (const row of singles.all()) add('run', row, [row])
    for (const row of reports.all()) add('report', row)
    for (const row of queue?.paused() ?? []) items.push({...row,title:title(row.title),reason:title(row.reason),
      kind:'queue',status:'paused',target:'queue',action:'处理队列',agents:[]})
    for (const row of recovery?.list() ?? []) items.push({...row,title:title(row.title),kind:'run',status:'paused',
      reason:'服务中断，原进程未连接',target:'recovery',action:'查看恢复选项',agents:[row.agent]})
    return items.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) ||
      (b.created || '').localeCompare(a.created || '') || b.id - a.id)
  }
  function needsCount() {
    return waitingCount()+paused.get().n+(queue?.paused().length ?? 0)+(recovery?.list().length ?? 0)
  }
  return { list, waitingCount, needsCount }
}
