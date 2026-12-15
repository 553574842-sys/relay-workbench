import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { arkQuotaRows, bailianEvidence, bailianQuotaRows, quotaRouteInfo, readCloudQuotaCards } from './cloud-quota.mjs'

test('converts Bailian usage ratios to percentages and preserves known reset times', () => {
  assert.deepEqual(bailianQuotaRows({
    per1MonthPercentage: 0.9425, per1MonthResetTime: 1796572800000,
    per5HourPercentage: 0, per5HourResetTime: -1, per1WeekResetTime: 1796400000000,
    hasQuotaData: true,
  }), [
    { label: '5 小时额度', usedPercent: 0, resetAt: undefined, value: '' },
    { label: '月度额度', usedPercent: 94.25, resetAt: '2026-12-06T16:00:00.000Z', value: '' },
  ])
  assert.deepEqual(bailianQuotaRows({ per1MonthPercentage: 1, per1MonthResetTime: 1796572800000 }), [
    { label: '月度额度', usedPercent: 100, resetAt: '2026-12-06T16:00:00.000Z', value: '' },
  ])
  assert.deepEqual(bailianQuotaRows({ hasQuotaData: false }), [])
  assert.deepEqual(bailianQuotaRows({ hasQuotaData: false, per1MonthPercentage: 0, per1MonthResetTime: 1796572800000 }), [])
})

test('route observations expose only allowed metadata and cannot attest to a console account', () => {
  const route = { id:'cc-switch:sample', env:{
    ANTHROPIC_BASE_URL:'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    ANTHROPIC_AUTH_TOKEN:'sk-sp-private-token',
  } }
  const history = {
    verification:{ checked:'2026-11-29 13:03:10', status:'failed', code:'monthly_quota', message:'private-error' },
    latest:{ id:75, created:'2026-12-15 11:07:41', status:'done', prompt:'private-prompt' },
  }
  const info = bailianEvidence(route, history)
  assert.match(info.plan,/格式符合/)
  assert.doesNotMatch(quotaRouteInfo({...route, model:route.env.ANTHROPIC_AUTH_TOKEN}),/sk-sp|private/)
  assert.deepEqual(info.records,[
    { title:'任务 #75', status:'运行成功', at:'2026-12-15T11:07:41.000Z' },
    { title:'主动验证', status:'月度额度用尽', at:'2026-11-29T13:03:10.000Z' },
  ])
  assert.doesNotMatch(JSON.stringify(info),/private|sk-sp|同一账号/)
  assert.equal(bailianEvidence({id:'native'},history),undefined)
  assert.match(bailianEvidence({...route,env:{}},history).plan,/未核实/)
  assert.match(bailianEvidence(route,{...history,paused:true}).warning,/暂停/)
  assert.equal(bailianEvidence({...route,problem:{code:'model'}},history).warning,'模型不可用')
  history.latest.status='failed'
  assert.match(bailianEvidence(route,history).records[0].status,/无法据此判断连接/)
  history.verification.checked='2026-12-16 14:12:10'
  assert.equal(bailianEvidence(route,history).records[0].title,'主动验证')
})
test('keeps Ark Agent Plan and Coding Plan windows separate and hides account identifiers', () => {
  const rows = arkQuotaRows({ viewer: { account_id: 'private-account', user_name: 'private-name' }, items: [
    { product: 'agent-plan', subscribed: true, periods: [
      { label: '5h', used: 250, total: 1000, percent: 25, reset_at: '2026-12-06T08:00:00+08:00' },
      { label: 'monthly', used: 1, total: 8 },
    ] },
    { product: 'coding-plan', subscribed: true, periods: [
      { label: 'weekly', percent: 0 }, { label: 'session', percent: 'bad' },
    ] },
    { product: 'coding-plan-team', error: 'AccessDenied request private-id' },
    { product: 'agent-plan-team', subscribed: false, periods: [{ label: 'monthly', percent: 0 }] },
  ] })
  assert.deepEqual(rows, [
    { label: 'Agent Plan 个人版', heading: true },
    { label: '5 小时额度', usedPercent: 25, resetAt: '2026-12-06T00:00:00.000Z', value: '余 750 / 1,000' },
    { label: '月度额度', usedPercent: 12.5, resetAt: undefined, value: '余 7 / 8' },
    { label: 'Coding Plan 个人版', heading: true },
    { label: '周额度', usedPercent: 0, resetAt: undefined, value: '' },
    { label: 'Coding Plan 企业版', value: '当前登录身份无法查询此套餐。' },
  ])
  assert.doesNotMatch(JSON.stringify(rows), /private/)
  assert.throws(() => arkQuotaRows({ items: null }), /Invalid/)
})

test('retries a temporary Bailian timeout on the first quota read without retrying authentication failures', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-cloud-quota-'))
  const env = { bailian: process.env.WORKBENCH_BAILIAN_CLI, ark: process.env.WORKBENCH_ARKCLI }
  t.after(async () => {
    for (const [key, value] of [['WORKBENCH_BAILIAN_CLI', env.bailian], ['WORKBENCH_ARKCLI', env.ark]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  })
  process.env.WORKBENCH_BAILIAN_CLI = join(directory, 'bailian.mjs')
  process.env.WORKBENCH_ARKCLI = join(directory, 'ark.mjs')
  await writeFile(process.env.WORKBENCH_ARKCLI, "console.log(JSON.stringify({items:[]}))\n")
  await writeFile(process.env.WORKBENCH_BAILIAN_CLI, `
    import { appendFileSync, existsSync, readFileSync } from 'node:fs'
    const first = !existsSync('attempts')
    appendFileSync('attempts', '1')
    const mode = readFileSync('mode', 'utf8')
    if (mode === 'auth') {
      console.error('Console token expired')
      process.exitCode = 3
    } else if (first || mode === 'persistent') {
      console.error('Request timed out.')
      process.exitCode = 5
    } else {
      console.log(JSON.stringify({ accountId:'1000000005678', per1MonthPercentage: 1, per1MonthResetTime: 1796572800000 }))
    }
  `)

  for (const [mode, expectedAttempts] of [['temporary', '11'], ['persistent', '11'], ['auth', '1']]) {
    await writeFile(join(directory, 'mode'), mode)
    await rm(join(directory, 'attempts'), { force: true })
    const [bailian] = await readCloudQuotaCards(directory, { id:'cc-switch:sample', label:'百炼', model:'sample', auth:'private-key' })
    assert.match(bailian.routeInfo,/账号关联未核实/)
    assert.equal(bailian.agent,undefined)
    assert.doesNotMatch(JSON.stringify(bailian),/private-key|1000000005678/)
    assert.equal(await readFile(join(directory, 'attempts'), 'utf8'), expectedAttempts, mode)
    if (mode === 'temporary') {
      assert.equal(bailian.message, '')
      assert.match(bailian.identity,/尾号 5678/)
      assert.deepEqual(bailian.rows, [
        { label: '月度额度', usedPercent: 100, resetAt: '2026-12-06T16:00:00.000Z', value: '' },
      ])
    } else {
      assert.equal(bailian.rows.length, 0)
      assert.match(bailian.message, mode === 'auth' ? /已过期.*请登录/ : /暂时无法读取/)
    }
  }
})
