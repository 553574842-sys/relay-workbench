import { recordedTest } from './project-tests.mjs'

const labels = { 接力: 'relay', 运行: 'run', 待办: 'todo' }
const kinds = { relay: '接力', run: '运行', todo: '待办' }
const referencePattern = /(?<![\w])(?<type>接力|运行|待办|relay|run|todo)\s*(?:编号\s*)?#\s*(?<id>\d+)(?![\w-])/gi
const roundPattern = /(?<latest>(?:最新|最近|最终|最后)(?:的)?\s*(?:一?轮|一次(?:返工|返改)))|(?<first>首轮|初轮)|返工\s*(?:第\s*)?(?<rework>[一二两三四五六七八九十0-9]+)\s*(?:轮|次)?|第\s*(?<ordinal>[一二两三四五六七八九十0-9]+)\s*轮/g
const agentPattern = /\b(?:codex|claude(?:[ -]code)?|ds(?:[ -]?harness|h)|deepseek[ -]?harness|antigravity|agy|grok[ -]?bot)\b/gi
const count = value => ({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 })[value] ?? Number(value)
const fold = text => text.normalize('NFC').toLowerCase().trim()

function agentNames(text) {
  return new Set([...text.matchAll(agentPattern)].map(([word]) => {
    const name = word.toLowerCase()
    if (name.startsWith('claude')) return 'claude'
    if (name.startsWith('ds') || name.startsWith('deepseek')) return 'dsh'
    return name === 'agy' ? 'antigravity' : name.startsWith('grok') ? 'grokbot' : name
  }))
}

function referencedRecords(query) {
  const text = query.normalize('NFKC')
  const refs = [...text.matchAll(referencePattern)].map(({ groups: { type, id } }) => ({
    kind: labels[type] ?? type.toLowerCase(), id,
  }))
  const rounds = [...new Set([...text.matchAll(roundPattern)].map(({ groups }) =>
    groups.latest ? 'latest' : groups.first ? 0 : groups.rework ? count(groups.rework) : count(groups.ordinal) - 1))]
  if (!refs.length && rounds.length) {
    const bare = [...new Set([...text.matchAll(/(?<![\w#])#\s*(\d+)(?![\w-])/g)].map(match => match[1]))]
    if (bare.length === 1) refs.push({ kind: 'relay', id: bare[0] })
    else if (bare.length > 1) return { ambiguous: true }
    else if (rounds.includes('latest') && /找|查|看|证据|日志|结果|记录|哪次/.test(text)) refs.push({ kind: 'relay', id: null })
  }
  if (!refs.length) return null
  return { refs, rounds, agents: agentNames(text), lastNode: /最后\s*(?:一位|一棒|的节点)/.test(text) }
}

export const hasRecordReference = query => Boolean(referencedRecords(query))

export function createExactRecall(db) {
  const runRecord = db.prepare(`
    SELECT r.id,r.agent,r.status,r.task,r.output,r.error,rr.report,rc.tests,
      m.batch AS relay,m.attempt,m.stage,f.detail AS failure
    FROM runs r LEFT JOIN run_reports rr ON rr.run=r.id LEFT JOIN run_connections rc ON rc.run=r.id
    LEFT JOIN relay_members m ON m.run=r.id LEFT JOIN relay_test_failures f ON f.run=r.id
    WHERE r.project=? AND r.id=? AND r.status!='running'
  `)
  const todoRecord = db.prepare("SELECT id,title,state,source,evidence FROM todos WHERE project=? AND id=? AND state!='deleted'")
  const deletedTodos = db.prepare("SELECT title,source FROM todos WHERE project=? AND state='deleted'")
  const relayRecord = db.prepare('SELECT id FROM relay_batches WHERE project=? AND id=?')
  const latestRelay = db.prepare('SELECT id FROM relay_batches WHERE project=? AND EXISTS (SELECT 1 FROM relay_members WHERE batch=relay_batches.id) ORDER BY id DESC LIMIT 1')
  const members = db.prepare(`
    SELECT r.id,r.agent,m.attempt,m.stage FROM relay_members m
    JOIN relay_batches b ON b.id=m.batch JOIN runs r ON r.id=m.run
    WHERE b.project=@project AND r.project=@project AND b.id=@relay ORDER BY m.attempt,m.stage,r.id
  `)

  return (project, query, currentRelay) => {
    const parsed = referencedRecords(query)
    if (!parsed) return null
    const hits = new Map()
    const notices = new Set()
    if (parsed.ambiguous) {
      return { hits: [], notices: ['出现了多个未标明类型的编号，请用「接力 #编号」指定要查看的接力。'] }
    }

    const retired = deletedTodos.all(project).map(row => ({ title: fold(row.title), source: row.source }))
    function findRun(id) {
      const row = runRecord.get(project, id)
      return row && !retired.some(mark => mark.source === id || (mark.title &&
        [row.task, row.output, row.error].some(field => fold(field).includes(mark.title)))) ? row : null
    }

    function addRun(row) {
      const key = 'run:' + row.id
      if (hits.has(key)) return
      const report = row.report && JSON.parse(row.report)
      const failure = row.failure && JSON.parse(row.failure)
      const test = recordedTest(report, row.tests, failure)
      const verification = row.tests && report?.verification?.split('\nAgent 补充：', 1)[0].slice(0, 500)
      const tree = report?.reviewWorkspace?.tree || report?.reviewTree
      hits.set(key, { kind: 'run', id: row.id, run: row.id, agent: row.agent, status: row.status,
        title: row.task.slice(0, 450), excerpt: [row.error, report?.summary || row.output].filter(Boolean).join('\n').slice(0, 600),
        ...(row.relay != null && { relay: row.relay, attempt: row.attempt, stage: row.stage }),
        ...(tree && { gitSnapshot: tree }), ...(verification && { sourceVerification: verification }),
        ...(test && { test: { ...test, log: test.log?.slice(0, 3500), ...(failure?.failedCases && { failedCases: failure.failedCases }) } }),
      })
    }

    for (const ref of parsed.refs) {
      const id = Number(ref.id)
      const missing = '当前项目找不到' + kinds[ref.kind] + ' #' + ref.id + ' 的可用证据，请核对项目和编号。'
      if (ref.id !== null && (!Number.isSafeInteger(id) || id < 1)) { notices.add(missing); continue }
      if (ref.kind === 'run') {
        const run = findRun(id)
        if (run) addRun(run)
        else notices.add(missing)
      } else if (ref.kind === 'todo') {
        const todo = todoRecord.get(project, id)
        if (!todo) { notices.add(missing); continue }
        const source = todo.source == null ? null : findRun(todo.source)
        hits.set('todo:' + id, { kind: 'todo', id, title: todo.title, status: todo.state, run: source?.id,
          excerpt: todo.evidence.slice(0, 600) })
        if (source) addRun(source)
        else if (todo.source != null) notices.add('当前项目的待办 #' + id + ' 没有可用的来源运行。')
      } else {
        const relay = ref.id === null
          ? currentRelay ?? latestRelay.get(project)?.id
          : relayRecord.get(project, id)?.id
        if (relay == null) { notices.add(ref.id === null ? '当前项目没有可查的接力轮次。' : missing); continue }
        const runs = members.all({ project, relay })
        const latest = runs.at(-1)?.attempt
        const selected = new Set((parsed.rounds.length ? parsed.rounds : ['latest']).map(round => round === 'latest' ? latest : round))
        for (const attempt of selected) {
          // A resumed node can have several runs in one round. Use the last record for that stage.
          let nodes = [...new Map(runs.filter(row => row.attempt === attempt).map(row => [row.stage, row])).values()]
          if (parsed.agents.size) nodes = nodes.filter(row => parsed.agents.has(row.agent))
          if (parsed.lastNode) nodes = nodes.slice(-1)
          const evidence = nodes.map(row => findRun(row.id)).filter(Boolean)
          if (evidence.length) evidence.forEach(addRun)
          else {
            const label = attempt === undefined ? '最近一轮' : attempt === 0 ? '首轮' : '返工 ' + attempt
            notices.add('当前项目的接力 #' + relay + ' ' + label + '没有对应的可用运行证据。')
          }
        }
      }
    }
    return { hits: [...hits.values()], notices: [...notices] }
  }
}
