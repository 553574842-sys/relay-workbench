import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { advanceRelay, planRework, reworkStopped } from './relay.mjs'
import { createWorkbenchSettings } from './workbench-settings.mjs'

test('uses existing defaults and saves a section without replacing other preferences', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const settings = createWorkbenchSettings(db)
    assert.deepEqual(settings.read(), { defaultMode: 'review', collapseSteps: false, reworkLimit: 2 })
    settings.save({ collapseSteps: true })
    settings.save({ defaultMode: 'write', reworkLimit: 0 })
    assert.deepEqual(createWorkbenchSettings(db).read(), { defaultMode: 'write', collapseSteps: true, reworkLimit: 0 })
    for (const changes of [{ defaultMode: 'other' }, { collapseSteps: 1 }, { reworkLimit: -1 }, { reworkLimit: 3 }, { reworkLimit: '1' }]) {
      assert.throws(() => settings.save(changes), /无效|必须/)
    }
    assert.equal(settings.read().reworkLimit, 0)
  } finally { db.close() }
})

test('applies the saved retry limit to sequential and parallel review failures', () => {
  const steps = [
    { agent: 'codex', mode: 'write', task: '修复测试' },
    { agent: 'dsh', mode: 'review' },
    { agent: 'antigravity', mode: 'review' },
  ]
  const failure = { agent: 'dsh', id: 13, status: 'failed', testFailure: { exitCode: 1 } }
  for (const limit of [0, 1, 2]) {
    for (let attempt = 0; attempt <= limit; attempt++) {
      const serial = advanceRelay(steps, { stage: 1, attempt }, failure, limit)
      const parallel = planRework(steps, attempt, [failure], limit)
      if (attempt === limit) {
        assert.deepEqual(serial, { status: 'failed', outcome: 13, failure: 13, exhausted: true })
        assert.equal(parallel, null)
      } else {
        assert.deepEqual(serial, { ...parallel, failure: 13 })
        assert.match(serial.task, new RegExp('第 ' + (attempt + 1) + '/' + limit + ' 次.*运行 #13'))
      }
    }
  }
  assert.match(reworkStopped(0), /未启用/)
  assert.match(reworkStopped(1), /返工 1 次/)
  assert.match(advanceRelay(steps, { stage: 1, attempt: 1 }, failure).task, /第 2\/2 次/)
})
