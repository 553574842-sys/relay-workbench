import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createExactRecall } from './project-recall.mjs'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE runs(id INTEGER PRIMARY KEY, project INTEGER, agent TEXT, status TEXT, task TEXT, output TEXT, error TEXT);
    CREATE TABLE todos(id INTEGER PRIMARY KEY, project INTEGER, title TEXT, state TEXT, source INTEGER, evidence TEXT);
    CREATE TABLE run_reports(run INTEGER PRIMARY KEY, report TEXT);
    CREATE TABLE run_connections(run INTEGER PRIMARY KEY, tests TEXT);
    CREATE TABLE relay_batches(id INTEGER PRIMARY KEY, project INTEGER);
    CREATE TABLE relay_members(run INTEGER PRIMARY KEY, batch INTEGER, stage INTEGER, attempt INTEGER);
    CREATE TABLE relay_test_failures(run INTEGER PRIMARY KEY, detail TEXT);
    INSERT INTO runs VALUES
      (32, 3, 'antigravity', 'done', '记下索引回归待办', '完整测试通过', ''),
      (35, 4, 'codex', 'done', '修复 clamp.js', '处理上界', ''),
      (36, 4, 'claude', 'failed', '核查 clamp.js', '', '百炼月度额度已用尽'),
      (56, 7, 'dsh', 'failed', '跑完整 Jest', '', '退出码 1'),
      (57, 7, 'antigravity', 'done', '独立完整验收', '', ''),
      (58, 7, 'codex', 'done', '修复 clamp.js', '补齐上界', ''),
      (59, 7, 'dsh', 'done', '完整回归', '', ''),
      (60, 7, 'antigravity', 'done', '独立完整验收', '', ''),
      (61, 7, 'antigravity', 'running', '仍在重跑本轮', '', '');
    INSERT INTO todos VALUES (12, 3, '保留原始索引日志', 'done', 32, '勾销证据'),
      (14, 3, '已删除的待办', 'deleted', NULL, '不再召回');
    INSERT INTO relay_batches VALUES (6, 4), (11, 7), (12, 7);
    INSERT INTO relay_members VALUES (35,6,0,0), (36,6,1,0), (56,11,1,0), (57,11,2,0),
      (58,11,0,1), (59,11,1,1), (60,11,2,1);
  `)
  db.prepare("INSERT INTO relay_test_failures VALUES (56,?)").run(JSON.stringify({
    command: 'npm.cmd test', exitCode: 1, failedCases: ['private-temp-boundary.test.js'], log: 'Expected: 10\nReceived: 12',
  }))
  db.prepare("INSERT INTO run_reports VALUES (60,?)").run(JSON.stringify({
    verification: '实际单测执行：npm.cmd test\n退出码 0 · 3 项测试 · 3 通过',
    reviewWorkspace: { tree: 'saved-tree' },
  }))
  db.exec("INSERT INTO run_connections VALUES (56,'failed'),(60,'passed');")
  return { db, recall: createExactRecall(db) }
}
const ids = result => result.hits.map(row => row.id)

test('looks up exact run or todo and its original source within the current project', t => {
  const { recall } = fixture(t)
  assert.deepEqual(ids(recall(7, '找运行 ＃５６ 的证据')), [56])
  assert.equal(recall(7, '核对运行 #56').hits[0].test.exitCode, 1)
  const todo = recall(3, '核对待办 #12 的内容')
  assert.deepEqual(ids(todo), [12, 32])
  assert.equal(todo.hits[0].title, '保留原始索引日志')
  assert.equal(todo.hits[0].run, 32)
  assert.deepEqual(ids(recall(7, '找待办 #12')), [])
  assert.match(recall(7, '找待办 #12').notices[0], /当前项目找不到待办 #12/)
})

test('separates first, rework and latest-round evidence before choosing an Agent', t => {
  const { recall } = fixture(t)
  const first = recall(7, '接力 #11 首轮 DSH 为什么失败？').hits[0]
  assert.equal(first.id, 56)
  assert.equal(first.attempt, 0)
  assert.deepEqual(first.test.failedCases, ['private-temp-boundary.test.js'])
  assert.match(first.test.log, /Expected: 10/)
  const last = recall(7, '看 #11 最后一轮 Antigravity 的验收').hits[0]
  assert.equal(last.id, 60)
  assert.equal(last.attempt, 1)
  assert.equal(last.gitSnapshot, 'saved-tree')
  assert.equal(last.test.exitCode, 0)
  assert.deepEqual(ids(recall(7, '接力 #11 返工第 1 次 DSH')), [59])
  assert.deepEqual(ids(recall(7, '最近一轮最后一位的验收证据')), [60])
})

test('reports unavailable scoped evidence and preserves keyword fallback for free descriptions', t => {
  const { db, recall } = fixture(t)
  assert.equal(recall(7, '排查双路 Jest 证据'), null)
  assert.equal(recall(7, '首轮先改 clamp.js'), null)
  assert.equal(recall(7, '#56'), null)
  for (const query of ['运行 #35 的 clamp.js','接力 #6 最终轮','接力 #11 返工 9 DSH','运行 #61']) {
    const found = recall(7, query)
    assert.deepEqual(found.hits, [], query)
    assert.match(found.notices[0], /当前项目/, query)
  }
  assert.deepEqual(ids(recall(3, '待办 #14')), [])
  db.exec("INSERT INTO todos VALUES (15,3,'删除后过滤关联来源','deleted',32,'');")
  assert.deepEqual(ids(recall(3, '运行 #32')), [])
  assert.deepEqual(ids(recall(3, '待办 #12')), [12])
})

test('a still-running retry for a stage does not substitute an old attempt', t => {
  const { db, recall } = fixture(t)
  db.exec("INSERT INTO relay_members VALUES (61,11,2,1);")
  const latest = recall(7, '接力 #11 最后一轮 Antigravity 的结果')
  assert.deepEqual(latest.hits, [])
  assert.match(latest.notices[0], /返工 1/)
  assert.deepEqual(ids(recall(7, '接力 #11 首轮 Antigravity 的结果')), [57])
})
