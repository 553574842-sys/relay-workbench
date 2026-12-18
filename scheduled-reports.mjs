import { createHash, randomUUID } from 'node:crypto'

const reportAgents = new Set(['template', 'codex', 'claude'])
const minute = 60_000
const maxDataBytes = 1_000_000

function reportText(value, max, label, optional = false) {
  if (typeof value !== 'string' || value.trim().length > max || (!optional && !value.trim())) {
    throw Error(label + '格式无效或超过 ' + max + ' 字符。')
  }
  return value.trim()
}

function httpAddress(value, label, optional = false) {
  const text = reportText(value ?? '', 2048, label, optional)
  if (!text) return ''
  let url
  try { url = new URL(text) } catch { throw Error(label + '需要完整的 HTTP 或 HTTPS 地址。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error(label + '需要不含登录信息的 HTTP 或 HTTPS 地址。')
  return url.href
}

function tokenReference(value, label) {
  const name = reportText(value ?? '', 120, label, true)
  if (name && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw Error(label + '须填写环境变量名。')
  return name
}

function localClock(zone) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
  } catch { throw Error('运行时区无效，请填写 IANA 时区，例如 Asia/Hong_Kong。') }
}

function clockParts(clock, stamp) {
  const parts = Object.fromEntries(clock.formatToParts(stamp).map(({ type, value }) => [type, value]))
  return { day: parts.year + '-' + parts.month + '-' + parts.day, time: parts.hour + ':' + parts.minute }
}

export function nextReportTime(time, zone, after, skipToday = false) {
  const clock = localClock(zone)
  const skipped = skipToday && clockParts(clock, after).day
  for (let at = Math.floor(after / minute) * minute + minute; at <= after + 3 * 24 * 60 * minute; at += minute) {
    const local = clockParts(clock, at)
    if (local.day !== skipped && local.time === time) return at
  }
  throw Error('无法计算下次运行时间。')
}

function parseConfig(input) {
  const name = reportText(input.name, 100, '报告名称')
  const source = httpAddress(input.source, '数据地址')
  const webhook = httpAddress(input.webhook, '接收地址', true)
  const query = reportText(input.query, 240, '知识库关键词')
  const brief = reportText(input.brief ?? '', 1800, '报告要求', true)
  const agent = input.agent ?? 'template'
  if (!reportAgents.has(agent)) throw Error('报告生成方式无效。')
  const zone = reportText(input.zone, 80, '运行时区')
  localClock(zone)
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw Error('请选择有效的每日运行时间。')
  if (typeof input.enabled !== 'boolean') throw Error('定时开关无效。')
  if (input.enabled && !webhook) throw Error('开启定时投递前，请填写接收报告的 Webhook 地址。')
  return { name, source, webhook, query, brief, agent, zone, time: input.time, enabled: input.enabled,
    sourceToken: tokenReference(input.sourceToken, '取数密钥变量'), deliveryToken: tokenReference(input.deliveryToken, '投递密钥变量') }
}

const documentVersion = row => createHash('sha256').update(JSON.stringify([row.title,row.body])).digest('hex')

export function documentCheck(db) {
  const current = db.prepare('SELECT title,body FROM report_documents WHERE project=? AND id=?')
  return (project, versions) => versions.every(([id, version]) => {
    const row = current.get(project,id)
    return row && documentVersion(row) === version
  })
}

export function matchArticles(rows, query, capture) {
  const normalize = value => value.normalize('NFKC').toLowerCase()
  const terms = [...new Set(normalize(query).split(/[\s,，、]+/u).filter(Boolean))].slice(0, 12)
  const matchesByScore = rows.flatMap(row => {
    const title = normalize(row.title)
    const body = normalize(row.body)
    const score = terms.reduce((total, term) => total + (title.includes(term) ? 2 : 0) + (body.includes(term) ? 1 : 0), 0)
    if (!score) return []
    const matches = terms.map(term => body.indexOf(term)).filter(index => index >= 0)
    const first = matches.length ? Math.min(...matches) : 0
    const start = Math.max(0, first - 60)
    return [{ id: row.id, title: row.title, excerpt: (start ? '…' : '') + row.body.slice(start, start + 480), score }]
  }).sort((a, b) => b.score - a.score || a.id - b.id).slice(0, 6)
    .map(({ score, ...reference }) => reference)
  if (capture) {
    const used = new Set(matchesByScore.map(item => item.id))
    capture(rows.filter(row => used.has(row.id)).map(row => [row.id, documentVersion(row)]))
  }
  return matchesByScore
}

// A scheduled report must apply the same redaction as the canvas before the
// source payload reaches a model, a saved report or the delivery endpoint.
export function sanitizeReportData(data,...names) {
  const secrets = names.map(name => name && process.env[name]).filter(Boolean)
  return JSON.parse(JSON.stringify(data,(key,value)=>{
    if (/password|secret|token|cookie|api.?key|authorization|密钥|密码/i.test(key)) return '[已隐藏]'
    if (typeof value === 'string') for (const secret of secrets) value = value.replaceAll(secret,'[已隐藏]')
    return value
  }))
}

class ReportChanged extends Error {}
class DeliveryUnknown extends Error {}

function authorization(name) {
  if (!name) return {}
  const token = process.env[name]
  if (!token || /[\r\n]/.test(token)) throw Error('指定的密钥环境变量未配置或格式无效。')
  return { authorization: 'Bearer ' + token }
}

export async function request(fetcher, url, options, label) {
  const headers = { ...options.headers, ...authorization(options.token) }
  let response
  try {
    response = await fetcher(url, { method: options.method, body: options.body, headers,
      redirect: 'error', signal: AbortSignal.timeout(25_000) })
  } catch (error) {
    if (options.delivery) throw new DeliveryUnknown('未收到完整的投递回执，发送结果未知。请先核对接收端。')
    throw Error(error.name === 'TimeoutError' ? label + '超时。' : label + '失败，请检查地址和网络；跳转地址需直接填写。')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw Error(label + '收到 HTTP ' + response.status + '。')
  }
  return response
}

async function readBytes(response) {
  const parts = []
  let bytes = 0
  if (!response.body) throw Error('数据接口没有返回 JSON。')
  for await (const part of response.body) {
    bytes += part.length
    if (bytes > maxDataBytes) throw Error('数据超过 1 MB，请在接口中缩小查询范围。')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

export async function readData(response) {
  const bytes = await readBytes(response)
  try { return JSON.parse(bytes.toString('utf8')) }
  catch { throw Error('数据接口没有返回有效 JSON。') }
}

// A successful HTTP exchange can still contain a refusal. Keep response data
// out of run logs, downstream variables and model prompts.
export async function checkDeliveryReceipt(response) {
  const summary = '接收端返回 HTTP ' + response.status
  if (response.status === 204 || response.status === 205) return summary
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || ''
  const unknown = () => new DeliveryUnknown(summary + '，无法确认回执，发送结果未知。请先核对接收端。')
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    await response.body?.cancel().catch(() => {})
    throw unknown()
  }
  const json = type === 'application/json' || type.endsWith('+json')
  let receipt
  try {
    const bytes = response.body ? await readBytes(response) : Buffer.alloc(0)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
    if (!text && !json) return summary
    if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(text)) throw unknown()
    if (!json && !/^(?:[\[{]|false$)/.test(text)) return summary
    receipt = JSON.parse(text)
  } catch {
    throw unknown()
  }
  const code = receipt?.errcode
  const rejected = receipt === false || receipt?.ok === false || receipt?.success === false ||
    receipt?.accepted === false || (typeof receipt?.status === 'string' && /^(?:failed|rejected|denied|error)$/i.test(receipt.status)) ||
    (['number','string'].includes(typeof code) && /^-?\d+$/.test(String(code)) && Number(code) !== 0)
  if (rejected) throw Error(summary + '，但回执明确拒绝了本次投递。请核对接收端。')
  return summary
}

export function formatReport(config, data, references) {
  const raw = JSON.stringify(data, null, 2)
  const preview = raw.slice(0, 10000)
  const count = Array.isArray(data) ? '返回 ' + data.length + ' 条记录。'
    : data && typeof data === 'object' ? '返回 ' + Object.keys(data).length + ' 个字段。' : '返回一个值。'
  const sources = references.length
    ? references.map(row => '- [' + row.id + '] ' + row.title + '\n  ' + row.excerpt.replace(/\r?\n/g, '\n  ')).join('\n')
    : '未找到匹配的资料。'
  return [
    '# ' + config.name, '## 数据摘要', count, raw.length > preview.length ? '以下为数据节选。' : '',
    preview.split('\n').map(line => '    ' + line).join('\n'), '## 知识库引用', sources,
  ].filter(Boolean).join('\n\n')
}

export function createScheduledReports(db, { fetcher = fetch, generate, onChange } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_workflows (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      config TEXT NOT NULL, next_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS report_workflows_due ON report_workflows(next_at) WHERE next_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS report_documents (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS report_runs (
      id INTEGER PRIMARY KEY, workflow INTEGER NOT NULL REFERENCES report_workflows(id),
      trigger TEXT NOT NULL, created INTEGER NOT NULL, finished INTEGER, status TEXT NOT NULL,
      steps TEXT NOT NULL, report TEXT, error TEXT,
      delivery_key TEXT NOT NULL UNIQUE, scheduled_for INTEGER,
      UNIQUE (workflow, scheduled_for)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS report_workflows_one_active ON report_runs(workflow) WHERE status = 'running';
  `)
  const workflowOne = db.prepare('SELECT * FROM report_workflows WHERE project = ? AND id = ?')
  const currentDocuments = documentCheck(db)
  const inFlight = new Map()
  const workflowList = db.prepare('SELECT * FROM report_workflows WHERE project = ? ORDER BY id DESC')
  const docList = db.prepare('SELECT * FROM report_documents WHERE project = ? ORDER BY id DESC')
  const runList = db.prepare(`
    SELECT r.id, r.workflow, r.trigger, r.created, r.finished, r.status, r.error
    FROM report_runs r JOIN report_workflows w ON w.id = r.workflow WHERE w.project = ?
    ORDER BY r.id DESC LIMIT 30
  `)
  const runOne = db.prepare(`
    SELECT r.* FROM report_runs r JOIN report_workflows w ON w.id = r.workflow WHERE w.project = ? AND r.id = ?
  `)
  const saveRun = db.prepare('UPDATE report_runs SET status = ?, steps = ?, report = ?, error = ?, finished = ? WHERE id = ?')
  const due = db.prepare(`
    SELECT w.* FROM report_workflows w WHERE w.next_at <= ?
      AND NOT EXISTS (SELECT 1 FROM report_runs r WHERE r.workflow = w.id AND r.status = 'running')
    ORDER BY w.next_at LIMIT 4
  `)
  const active = db.prepare("SELECT id FROM report_runs WHERE workflow = ? AND status = 'running'")
  const changeTime = db.prepare('UPDATE report_workflows SET next_at = ? WHERE id = ?')
  const insertRun = db.prepare(`
    INSERT INTO report_runs(workflow, trigger, created, status, steps, delivery_key, scheduled_for)
    VALUES (?, ?, ?, 'running', ?, ?, ?)
  `)

  function list(project) {
    return {
      workflows: workflowList.all(project).map(row => ({ id: row.id, nextAt: row.next_at, ...JSON.parse(row.config) })),
      documents: docList.all(project),
      runs: runList.all(project),
    }
  }

  function save(project, input) {
    const config = parseConfig(input)
    const row = input.id == null ? null : workflowOne.get(project, Number(input.id))
    if (input.id != null && !row) throw Error('找不到这条报告工作流。')
    const previous = row && JSON.parse(row.config)
    const nextAt = !config.enabled ? null
      : previous?.enabled && previous.time === config.time && previous.zone === config.zone ? row.next_at
        : nextReportTime(config.time, config.zone, Date.now())
    if (row) {
      db.prepare('UPDATE report_workflows SET config = ?, next_at = ? WHERE id = ?').run(JSON.stringify(config), nextAt, row.id)
      const live=inFlight.get(row.id)
      if (live && row.config!==JSON.stringify(config)) live.changed=true
      return { id: row.id, nextAt }
    }
    const saved = db.prepare('INSERT INTO report_workflows (project, config, next_at) VALUES (?, ?, ?)')
      .run(project, JSON.stringify(config), nextAt)
    return { id: saved.lastInsertRowid, nextAt }
  }

  function saveDocument(project, input) {
    const title = reportText(input.title, 120, '资料标题')
    const body = reportText(input.body, 16000, '资料正文')
    if (input.id == null) {
      return { id: db.prepare('INSERT INTO report_documents (project, title, body) VALUES (?, ?, ?)').run(project, title, body).lastInsertRowid }
    }
    const update = db.prepare('UPDATE report_documents SET title = ?, body = ? WHERE project = ? AND id = ?')
      .run(title, body, project, Number(input.id))
    if (!update.changes) throw Error('找不到这条资料。')
    return { id: Number(input.id) }
  }

  function removeDocument(project, input) {
    if (!db.prepare('DELETE FROM report_documents WHERE project = ? AND id = ?').run(project, Number(input.id)).changes) {
      throw Error('找不到这条资料。')
    }
    return {}
  }

  function detail(project, id) {
    const row = runOne.get(project, Number(id))
    if (!row) throw Error('找不到这次报告运行。')
    const { delivery_key, ...result } = row
    return { ...result, steps: JSON.parse(row.steps) }
  }

  async function execute(id, row, config, key, sendReport, steps) {
    let report = null
    let running
    let versions=[]
    const live={changed:false}
    inFlight.set(row.id,live)
    function checkSources() {
      const latest=workflowOne.get(row.project,row.id)
      if (live.changed || latest?.config!==row.config)
        throw new ReportChanged('运行期间关闭了投递或修改了报告配置。请核对后重新运行。')
      if (!currentDocuments(row.project,versions))
        throw new ReportChanged('引用的资料已修改或删除，请重新生成报告。')
    }
    function record(status, error = null) {
      saveRun.run(status, JSON.stringify(steps), report, error, status === 'running' ? null : Date.now(), id)
      onChange?.()
    }
    async function step(name, work) {
      running = steps.find(item => item.name === name)
      running.status = 'running'
      record('running')
      const summary = await work()
      Object.assign(running, { status: 'done', summary })
      record('running')
    }
    try {
      let data, references
      await step('取数', async () => {
        const response = await request(fetcher, config.source, { method: 'GET', token: config.sourceToken, headers: { accept: 'application/json' } }, '读取数据')
        data = sanitizeReportData(await readData(response),config.sourceToken,config.deliveryToken)
        return Array.isArray(data) ? '读取 ' + data.length + ' 条记录' : '已读取 JSON 数据'
      })
      await step('查知识库', () => {
        checkSources()
        references = matchArticles(docList.all(row.project), config.query, used=>{versions=used})
        return references.length ? references.map(reference => '[' + reference.id + '] ' + reference.title).join('、') : '未找到匹配的资料'
      })
      await step('生成报告', async () => {
        checkSources()
        const material = formatReport(config, data, references)
        if (config.agent === 'template') report = material
        else {
          if (!generate) throw Error('当前运行环境无法使用 Agent 生成报告。')
          const generated = await generate(config, material, row.project)
          checkSources()
          report = reportText(generated, 24000, 'Agent 报告')
          if (references.length) report += '\n\n## 资料来源\n' + references.map(row => '- [' + row.id + '] ' + row.title).join('\n')
        }
        return config.agent === 'template' ? '已生成 Markdown 数据和资料摘要' : '已生成报告并附上资料来源'
      })
      if (sendReport && config.enabled) {
        await step('发送报告', async () => {
          checkSources()
          const response = await request(fetcher, config.webhook, {
            method: 'POST', token: config.deliveryToken, delivery: true,
            headers: { 'content-type': 'application/json', 'idempotency-key': key },
            body: JSON.stringify({ id: key, title: config.name, report, sources: references.map(({ id, title }) => ({ id, title })) }),
          }, '投递报告')
          return checkDeliveryReceipt(response)
        })
      } else Object.assign(steps.at(-1), {
        status: 'skipped', summary: '试运行只生成报告',
      })
      record('done')
    } catch (error) {
      if (error instanceof ReportChanged) {
        report=null
        for (const item of steps) if (['running','pending'].includes(item.status)) {
          Object.assign(item,{status:'skipped',summary:error.message})
        }
        record('interrupted',error.message)
        return
      }
      const status = error instanceof DeliveryUnknown ? 'interrupted' : 'failed'
      if (running) Object.assign(running, { status, summary: error.message })
      record(status, error.message)
    } finally {
      if (inFlight.get(row.id)===live) inFlight.delete(row.id)
    }
  }

  function launch(row, trigger, now) {
    const scheduled = trigger === 'scheduled'
    const config = JSON.parse(row.config)
    const key = randomUUID()
    const steps = ['取数', '查知识库', '生成报告', '发送报告'].map(name => ({ name, status: 'pending' }))
    const nextAt = scheduled ? nextReportTime(config.time, config.zone, now, true) : null
    db.exec('BEGIN IMMEDIATE')
    let id
    try {
      if (active.get(row.id)) throw Error('这条工作流正在运行。')
      id = insertRun.run(row.id, trigger, now, JSON.stringify(steps), key, scheduled ? row.next_at : null).lastInsertRowid
      if (scheduled) changeTime.run(nextAt, row.id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    void execute(id, row, config, key, scheduled, steps).catch(() => console.error('报告运行记录写入失败。', id))
    return { id }
  }

  function preview(project, id) {
    const row = workflowOne.get(project, Number(id))
    if (!row) throw Error('请先保存这条报告工作流。')
    return launch(row, 'preview', Date.now())
  }

  function tick(now = Date.now()) {
    for (const row of due.all(now)) {
      try { launch(row, 'scheduled', now) } catch { console.error('无法启动定时报告。', row.id) }
    }
  }

  function recover() {
    const rows = db.prepare("SELECT id, steps, report FROM report_runs WHERE status = 'running'").all()
    for (const row of rows) {
      const steps = JSON.parse(row.steps)
      const step = steps.find(item => item.status === 'running')
      const note = step?.name === '发送报告' ? '服务中断，发送结果未知。请核对接收端。' : '本地服务中断。'
      if (step) Object.assign(step, { status: 'failed', summary: note })
      saveRun.run('interrupted', JSON.stringify(steps), row.report, note, Date.now(), row.id)
    }
  }

  return { list, save, saveDocument, removeDocument, detail, preview, tick, recover }
}
