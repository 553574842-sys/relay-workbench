import assert from 'node:assert/strict'
import test from 'node:test'
import { connectionFailure, connectionFailureText } from './agent-connections.mjs'

const date = new Date('2026-11-26T00:00:00Z')
const route = { label: '阿里云百炼 Token Plan' }

test('a Token Plan monthly exhaustion response takes precedence over its HTTP 429', () => {
  const result = connectionFailure(new Error('API Error: Request rejected (429) · Your token-plan 1-month quota has been exhausted. The quota will reset at 12-06 16:00:00 UTC.'), route, date)
  assert.equal(result.code, 'monthly_quota')
  assert.equal(result.resetAt, '2026-12-06T16:00:00.000Z')
  assert.match(connectionFailureText(result), /2026-12-06 16:00:00 UTC/)
})

test('a short-term 429 has its own classification', () => {
  const rate = connectionFailure(new Error('429 Too Many Requests: rate limit per minute exceeded.'), route, date)
  assert.equal(rate.code, 'rate')
  assert.equal(rate.resetAt, undefined)
})

test('parses year rollover and timezone offsets, omitting ambiguous or invalid dates', () => {
  const classify = (reset, at = date) => connectionFailure(new Error('429 Monthly quota exhausted. Reset at ' + reset), route, at).resetAt
  assert.equal(classify('01-01 03:30:00 UTC', new Date('2026-12-31T23:00:00Z')), '2027-01-01T03:30:00.000Z')
  assert.equal(classify('2026-12-07T00:00:00+08:00'), '2026-12-06T16:00:00.000Z')
  assert.equal(classify('2027-02-30T00:00:00Z'), undefined)
  assert.equal(classify('12-07 00:00:00'), undefined)
})
