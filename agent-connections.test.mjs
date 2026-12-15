import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { routeIssue, connectionFailure, connectionFailureText, connectionTimeline } from './agent-connections.mjs'

test('newer real results take precedence only on the same route and preserve the original probe', t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE runs(id INTEGER PRIMARY KEY,agent TEXT,status TEXT,created TEXT);
    CREATE TABLE run_connections(run INTEGER PRIMARY KEY,revision TEXT,error_code TEXT);
    INSERT INTO runs VALUES (1,'claude','done','2026-12-15 14:00:00'),(2,'claude','failed','2026-12-15 14:01:00');
    INSERT INTO run_connections VALUES(1,'same',NULL),(2,'other','rate');`)
  const check={status:'failed',checked:'2026-11-29 10:00:00',code:'monthly_quota'}
  const show=(rev,probe=check)=>connectionTimeline(db,'claude',rev,probe)
  assert.equal(show('same').status,'recent')
  assert.equal(show('same').verification.code,'monthly_quota')
  assert.equal(show('other').status,'issue')
  assert.equal(show('stale').latest,undefined)
  assert.equal(show('same',{...check,checked:'2026-12-15 14:05:00'}).status,'failed')
  db.exec("UPDATE run_connections SET error_code=NULL WHERE run=2")
  assert.equal(show('other',null).status,'unverified')
})

test('relay preview reports component changes and never infers equality from labels or a legacy pin', () => {
  const actual = { id:'native',revision:'new',parts:{ files:'a',env:'b', binary:'c' } }
  const saved = { route:{ id:'native' }, revision:'old' }
  const inspect = row => routeIssue('dsh','DSH',row,actual)
  assert.match(inspect(saved).message,/不足以确定/)
  assert.match(inspect({ ...saved,parts:{ files:'d',env:'b', binary:'e' } }).message,/启动程序、配置或凭据文件/)
  assert.equal(inspect({ ...saved, revision:'new' }), null)
  assert.ok(inspect(undefined))
  assert.doesNotMatch(JSON.stringify(inspect(saved)),/old|new|native/)
})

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
