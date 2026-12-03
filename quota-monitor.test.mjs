import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeQuotaReport } from './quota-monitor.mjs'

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
  assert.ok(cards.some(card => card.id === 'modelstudio' && card.agent === 'Claude Code'))
})

test('keeps unavailable and stale data distinct across the Claude providers', () => {
  const cards = normalizeQuotaReport(report([{
    id: 'modelstudio', status: 'error', error: 'credentials error: private path and secret',
  }, {
    id: 'anthropic', display_name: 'Claude', status: 'ready', stale: true,
    sections: [{ type: 'metric', label: 'Session', percent: 8 }],
  }]), false, true)
  assert.equal(cards[0].agent, 'Claude Code')
  assert.equal(cards[0].name, '阿里云百炼 Token Plan')
  assert.deepEqual(cards[0].rows, [])
  assert.match(cards[0].message, /登录/)
  assert.doesNotMatch(JSON.stringify(cards), /private path|secret/)
  assert.equal(cards[1].agent, undefined)
  assert.match(cards[1].message, /上次/)
  assert.equal(cards.find(card => card.id === 'antigravity').rows.length, 0)
  assert.throws(() => normalizeQuotaReport({ schema_version: 2, entries: [] }), /Unsupported/)
})
