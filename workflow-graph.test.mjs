import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { compileCanvas } from './workflow-graph.mjs'
import { canRework } from './relay.mjs'
import { createWorkflows } from './workflows.mjs'

function node(agent, pass, fail = null, mode = 'review') {
  return { id: agent, agent, mode, task: 'Task for ' + agent, x: 20, y: 120, pass, fail }
}

function graph(nodes, entry = nodes[0].id) {
  return { nodes, entry, start: { x: 0, y: 120 }, end: { x: 800, y: 120 } }
}

test('connections determine execution order and preserve structured task text', () => {
  const dsh = node('dsh', 'end', 'claude')
  dsh.task = '保留原文 → @Claude 是任务里的示例，不能被拆分。'
  const result = compileCanvas(graph([node('claude', 'end'), dsh, node('codex', 'dsh')], 'codex'))
  assert.deepEqual(result.steps.map(step => step.agent), ['codex', 'dsh', 'claude'])
  assert.deepEqual(result.steps[1].route, { mode: 'review', pass: null, fail: 2 })
  assert.equal(result.steps[1].task, dsh.task)
})

test('a connected linear four-Agent workflow retains automatic rework', () => {
  const result = compileCanvas(graph([
    node('codex', 'claude', null, 'write'), node('claude', 'dsh'),
    node('dsh', 'antigravity'), node('antigravity', 'end'),
  ]))
  assert.equal(canRework(result.steps), true)
})

test('rejects cycles and disconnected Agent nodes before saving', () => {
  assert.throws(() => compileCanvas(graph([node('codex', 'dsh'), node('dsh', 'codex')])), /循环连线/)
  assert.throws(() => compileCanvas(graph([node('codex', 'end'), node('dsh', 'end')])), /无法从开始到达/)
  assert.throws(() => compileCanvas(graph([node('codex', 'dsh', 'dsh'), node('dsh', 'end')])), /测试失败连线/)
})

test('parallel review fans out to two read-only test agents and joins at the end', () => {
  const input = { ...graph([node('codex', null, null, 'write'), node('dsh', 'end'), node('antigravity', 'end')]),
    parallel: ['dsh', 'antigravity'] }
  const output = compileCanvas(input)
  assert.deepEqual(output.canvas.parallel, input.parallel)
  assert.deepEqual(output.steps.map(step => step.agent), ['codex', 'dsh', 'antigravity'])
  assert.deepEqual(output.steps.map(step => step.mode), ['write', 'review', 'review'])
  assert.throws(() => compileCanvas({ ...input, parallel: ['dsh', 'dsh'] }), /并行审查需要/)
  assert.throws(() => compileCanvas({ ...input, nodes: input.nodes.map(item =>
    item.agent === 'dsh' ? { ...item, mode: 'write' } : item) }), /并行审查需要/)
})

test('stores a canvas alongside a legacy workflow without rewriting the legacy task', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE projects (id INTEGER PRIMARY KEY); CREATE TABLE runs (id INTEGER PRIMARY KEY, status TEXT); INSERT INTO projects VALUES (1)')
    const oldSteps = [node('codex', 'dsh'), node('dsh', 'end')].map(({ agent, task, mode }) => ({ agent, task, mode }))
    const workflows = createWorkflows(db, () => oldSteps)
    const [old] = workflows.save(1, { name: 'Legacy', mode: 'review', human: false, message: '@Codex review → @DSH verify' })
    const [saved, legacy] = workflows.save(1, { name: 'Canvas', human: true, canvas: graph([
      node('dsh', 'end'), node('codex', 'dsh', null, 'write'),
    ], 'codex') })
    assert.equal(legacy.message, old.message)
    assert.deepEqual(saved.canvas.nodes.map(item => item.id), ['dsh', 'codex'])
    assert.equal(workflows.workflow(1, saved.id).steps[0].mode, 'write')
    assert.equal(workflows.workflow(1, saved.id).human, true)
    assert.deepEqual(workflows.workflow(1, old.id).steps, oldSteps)
    assert.equal(workflows.remove(1, saved.id).length, 1)
    assert.equal(db.prepare('SELECT count(*) AS count FROM workflow_canvases').get().count, 0)
  } finally {
    db.close()
  }
})
