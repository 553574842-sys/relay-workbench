import assert from 'node:assert/strict'
import test from 'node:test'
import { createQuotaReader, normalizeQuotaReport } from './quota-monitor.mjs'

const report = entries => ({ schema_version: 1, entries })

test('keeps all quota windows, groups, balances and reset credits from ai-usagebar', () => {
  const cards = normalizeQuotaReport(report([{
    id: 'openai@work', display_name: 'Codex · work', status: 'ready', fetched_at: '2026-11-29T08:11:50Z',
    metrics: [{ label: 'Codex weekly', percent: 53 }],
    sections: [
      { type: 'text', label: 'Session', value: '' },
      { type: 'metric', label: 'Codex weekly', percent: 53, value: '53%', reset_at: '2026-12-04T06:03:40Z' },
      { type: 'text', label: 'Balance', value: '$0.00' },
      { type: 'block', label: 'Reset credits', body: ['Full reset · expires Dec 13', 'Full reset · expires Dec 26'] },
    ],
  }, {
    id: 'custom:other', display_name: 'Other provider', status: 'ready',
    metrics: [{ label: 'Monthly', percent: 0, reset_at: '1970-01-01T00:00:00Z' }],
  }]), true, true)
  assert.equal(cards.find(card => card.id === 'openai@work').name, 'Codex · work')
  assert.deepEqual(cards[0].rows, [
    { label: 'Session', heading: true },
    { label: 'Codex weekly', usedPercent: 53, value: '53%', resetAt: '2026-12-04T06:03:40.000Z' },
    { label: 'Balance', value: '$0.00' },
    { label: 'Reset credits', details: ['Full reset · expires Dec 13', 'Full reset · expires Dec 26'] },
  ])
  assert.equal(cards[1].rows[0].usedPercent, 0)
  assert.equal(cards[1].rows[0].resetAt, undefined)
  assert.ok(!cards.some(card => card.id === 'openai'))
  assert.ok(cards.some(card => card.id === 'modelstudio' && card.agent === undefined))
})

test('keeps unavailable and stale data distinct across the Claude providers', () => {
  const cards = normalizeQuotaReport(report([{
    id: 'modelstudio', status: 'error', error: 'credentials error: private path and secret',
  }, {
    id: 'anthropic', display_name: 'Claude', status: 'ready', stale: true,
    sections: [{ type: 'metric', label: 'Session', percent: 8 }],
  }]), false, true)
  assert.equal(cards[0].agent, undefined)
  assert.equal(cards[0].name, '阿里云百炼 Token Plan')
  assert.deepEqual(cards[0].rows, [])
  assert.match(cards[0].message, /登录/)
  assert.doesNotMatch(JSON.stringify(cards), /private path|secret/)
  assert.equal(cards[1].agent, undefined)
  assert.match(cards[1].message, /上次/)
  assert.equal(cards.find(card => card.id === 'antigravity').rows.length, 0)
  assert.throws(() => normalizeQuotaReport({ schema_version: 2, entries: [] }), /Unsupported/)
})

test('only concurrent reads of one route share a query and a changed connection discards pending data', async () => {
  const delayed = Promise.withResolvers()
  let route = { id:'cc-switch:sample', revision:'a', model:'same-model' }
  const revisions = []
  const ark = { vendor:'volcengine', rows:[{usedPercent:12}] }
  const read = createQuotaReader(() => route, revision => {
    revisions.push(revision)
    return { latest:{ id:17, created:'2026-01-01 12:00:00', status:'done' } }
  }, async () => ({ cards:[{ vendor:'modelstudio', name:'stale' }] }), async snapshot => {
    if (snapshot.revision === 'a') await delayed.promise
    return [{ vendor:'modelstudio', name:'百炼', identity:'console-' + snapshot.revision,
      routeInfo:'route-' + snapshot.revision, rows:[{usedPercent:1}] }, ark]
  })
  const pending = read()
  assert.equal(read(),pending)
  route = { ...route, revision:'b' }
  const current = await read()
  assert.equal(current.cards[0].identity,'console-b')
  assert.equal(current.cards[0].routeEvidence.records[0].title,'任务 #17')
  delayed.resolve()
  const obsolete = await pending
  assert.deepEqual(obsolete.cards[0].rows,[])
  assert.match(obsolete.cards[0].message,/配置已更改/)
  assert.doesNotMatch(JSON.stringify(obsolete),/console-a|route-a|stale|任务 #17/)
  assert.deepEqual(obsolete.cards[1],ark)
  assert.deepEqual(revisions,['b'])
})

test('an immediate manual refresh drops stale quota after login expiry without suppressing the route fault', async () => {
  let calls = 0
  let route = { id:'cc-switch:sample', revision:'rev' }
  const read = createQuotaReader(() => route, revision => {
    assert.equal(revision,'rev')
    return { verification:{ checked:'2026-11-29 13:03:10', status:'failed', code:'monthly_quota' } }
  }, async () => ({ cards:[] }), async () => [{ vendor:'modelstudio',
    ...(++calls === 1 ? { identity:'console-A', rows:[{usedPercent:1}] } : { rows:[], message:'已过期' }) }])
  const initial = (await read()).cards[0]
  assert.equal(initial.rows[0].usedPercent,1)
  assert.equal(initial.routeEvidence.records[0].status,'月度额度用尽')
  const refreshed = (await read()).cards[0]
  assert.deepEqual(refreshed.rows,[])
  assert.equal(refreshed.identity,undefined)
  assert.match(refreshed.message,/已过期/)
  assert.deepEqual(refreshed.routeEvidence,initial.routeEvidence)
  route = { id:'native', revision:'other' }
  assert.equal((await read()).cards[0].routeEvidence,undefined)
  assert.equal(calls,3)
})
