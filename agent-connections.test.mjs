import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentConnections, sameRelayRoute, routeIssue, connectionFailure, connectionFailureText, connectionTimeline } from './agent-connections.mjs'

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

test('legacy DSH diagnosis proves appended grants with the complete original hash and never permits dispatch', t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-'))
  const db = new DatabaseSync(':memory:')
  const env = ['DSH_HOME', 'WORKBENCH_DSH', 'DSH_TEST_SETTING'].map(key=>[key,process.env[key]])
  t.after(()=>{
    for (const [key,value] of env) {
      if (value === undefined) delete process.env[key]
      else process.env[key]=value
    }
    db.close()
    rmSync(home,{recursive:true,force:true})
  })
  process.env.DSH_HOME=home
  process.env.WORKBENCH_DSH=process.execPath
  delete process.env.DSH_TEST_SETTING
  const routes=createAgentConnections(db,home)
  const resolve=()=>routes.resolve('dsh',home)
  const file=join(home,'.credentials.yaml')
  const write=text=>writeFileSync(file,text)
  const block=name=>'  example/'+name+':\n    kind: grant\n    payload:\n      token: test-secret-'+name+'\n      tag: v:1\n'
  for(const newline of ['\n','\r\n']){
    const initial=('version: 1\nrecords:\n'+block('prior')).replaceAll('\n',newline)
    const extra=(block('recent')+block('another')).replaceAll('\n',newline)
    write(initial)
    const before=resolve()
    const legacy={revision:before.revision,route:routes.publicRoute(before)}
    const inspect=()=>routeIssue('dsh','DSH',legacy,resolve())
    write(initial+extra)
    const current=resolve()
    const issue=inspect()
    assert.match(issue.message,/新增了 2 条授权记录.*原断点校验一致.*无法确认账号和模型一致/)
    assert.doesNotMatch(JSON.stringify(issue),/secret|example|credentials|[0-9a-f]{32}|dsh-checkpoint/)
    assert.equal(sameRelayRoute(legacy,current),false)
    assert.throws(()=>routes.ready('dsh',before,home),{code:'route_changed'})
    assert.match(routeIssue('dsh','DSH',{...legacy,parts:before.parts},current).message,/本机登录凭据/)
    assert.equal(readFileSync(file,'utf8'),initial+extra)
    process.env.DSH_TEST_SETTING='changed-for-test'
    assert.doesNotMatch(inspect().message,/新增了/)
    delete process.env.DSH_TEST_SETTING
    for (const altered of [
      initial.replace('test-secret','updated')+extra,initial+extra.replace('grant','api-key'),
      initial+extra.replace('recent','prior'),initial+extra+'refs:\n  UNRELATED: extra\n',
      initial+extra+'#'.repeat(65536),initial+extra.replace('payload:','unknown:'),
    ]) {
      write(altered)
      assert.doesNotMatch(inspect().message,/新增了/)
      assert.ok(routeIssue('dsh','DSH',legacy,current))
    }
    write(initial)
    assert.equal(inspect(),null)
  }
})

test('DSH checkpoint checks include both overrides and disclose only the names of changed inputs', t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-review-'))
  const db = new DatabaseSync(':memory:')
  const prior = { DSH_HOME: process.env.DSH_HOME, WORKBENCH_DSH: process.env.WORKBENCH_DSH }
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  process.env.DSH_HOME = home
  process.env.WORKBENCH_DSH = process.execPath
  const routes = createAgentConnections(db, home)
  const resolve = () => routes.resolve('dsh', home)
  const paths = ['config.yaml', 'config.toml', '.credentials.yaml', 'profiles/acp/cordis.yml',
    'profiles/desktop/cordis.yml', 'profiles/acp/cordis.patch.yml', 'profiles/desktop/cordis.patch.yml']
  const names = ['YAML 主配置', 'TOML 主配置', '本机登录凭据', '后台配置', '桌面配置', '后台补充配置', '桌面补充配置']
  for (const profile of ['acp', 'desktop']) mkdirSync(join(home, 'profiles', profile), { recursive: true })
  const write = (i, value) => writeFileSync(join(home, paths[i]), value)
  paths.forEach((_, i) => write(i, 'fixture-secret'))
  const initial = resolve()
  const snapshot = JSON.parse(JSON.stringify({ revision: initial.revision, route: routes.publicRoute(initial), parts: initial.parts }))
  assert.doesNotMatch(JSON.stringify(snapshot.parts), /fixture-secret|dsh-review-/)
  const inspect = () => routeIssue('dsh', 'DSH', snapshot, resolve())
  for (const [i, name] of names.entries()) {
    write(i, 'fixture-override')
    const issue = inspect()
    assert.ok(issue.message.includes(name))
    assert.doesNotMatch(JSON.stringify(issue), /fixture-|dsh-review-|[0-9a-f]{32}/)
    assert.throws(() => routes.ready('dsh', initial, home), { code: 'route_changed' })
    if (i >= 5) assert.equal(initial.revision, resolve().revision)
    write(i, 'fixture-secret')
    assert.equal(inspect(), null)
    routes.ready('dsh', initial, home)
  }
  write(2, 'different')
  write(6, 'different')
  assert.match(inspect().message, /本机登录凭据、桌面补充配置/)
  assert.equal(sameRelayRoute(snapshot, { revision: initial.revision }), false)
  assert.equal(sameRelayRoute({ revision: initial.revision }, initial), true)
  const legacy = { revision: initial.revision, route: { id: initial.id } }
  const issue = routeIssue('dsh', 'DSH', legacy, { ...resolve(), model: undefined })
  assert.match(issue.message, /不足以确定.*无法据此确认账号和模型一致/)
  assert.doesNotMatch(issue.message, /桌面补充配置|本机登录凭据/)
})

test('DSH model approvals and saved pins are bound to both profile overrides, including a later deletion', t=>{
  const home=mkdtempSync(join(tmpdir(),'dsh-pin-'))
  const db=new DatabaseSync(':memory:')
  const prior={DSH_HOME:process.env.DSH_HOME,WORKBENCH_DSH:process.env.WORKBENCH_DSH}
  t.after(()=>{
    for (const [key,value] of Object.entries(prior)) {
      if(value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    db.close()
    rmSync(home,{recursive:true,force:true})
  })
  process.env.DSH_HOME=home
  process.env.WORKBENCH_DSH=process.execPath
  const routes=createAgentConnections(db,home)
  const resolve=()=>routes.resolve('dsh',home)
  const pin=(version,model='sample')=>routes.setModel({agent:'dsh',version,model,confirm:true},home)
  for(const profile of ['acp','desktop']){
    const folder=join(home,'profiles',profile)
    mkdirSync(folder,{recursive:true})
    const file=join(folder,'cordis.patch.yml')
    const before=resolve()
    writeFileSync(file,'model: original')
    const original=resolve()
    assert.equal(before.revision,original.revision)
    assert.throws(()=>pin(before.preference.version),/已变化/)
    pin(original.preference.version)
    const selected=resolve()
    assert.equal(selected.problem,undefined)
    assert.equal(selected.pinnedModel,'sample')
    writeFileSync(file,'model: replacement')
    assert.equal(resolve().problem?.code,'model')
    assert.throws(()=>pin(selected.preference.version,''),/已变化/)
    rmSync(file)
    assert.equal(resolve().problem?.code,'model')
    writeFileSync(file,'model: original')
    assert.equal(resolve().problem,undefined)
    pin(selected.preference.version,'')
    assert.equal(resolve().pinnedModel,undefined)
  }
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
