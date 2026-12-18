import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { advanceRelay, planRework, reworkStopped } from './relay.mjs'
import { createWorkbenchSettings } from './workbench-settings.mjs'
import { applyTypography, matchingPreset, typePresets } from './assets/typography.mjs'

test('uses independent desktop, conversation and mixed-language code faces', () => {
  const vars = {}
  const target = { style: { setProperty(key, value) { vars[key] = value } } }
  applyTypography(target, typePresets.codex)
  assert.equal(vars['--ui-size'], '14px')
  assert.equal(vars['--title-size'], '16px')
  assert.equal(vars['--chat-size'], '14px')
  assert.match(vars['--font-code'], /^"Consolas", "NSimSun"/)
  assert.equal(vars['--code-size'], '12px')
  applyTypography(target, typePresets.dsh)
  assert.equal(vars['--ui-size'], '14px')
  assert.equal(vars['--chat-size'], '14px')
  assert.match(vars['--font-code'], /^"Consolas", "Microsoft YaHei"/)
  assert.equal(vars['--code-size'], '11px')
  applyTypography(target, typePresets.claude)
  assert.match(vars['--font-chat'], /^"Georgia"/)
  assert.equal(vars['--chat-size'], '15px')
  assert.equal(vars['--ui-size'], '14px')
  assert.equal(vars['--code-size'], '13px')
  applyTypography(target, typePresets.relay)
  assert.equal(vars['--font-chat'], vars['--font-text'])
  assert.equal(vars['--ui-size'], '15px')
  assert.equal(vars['--title-size'], '18px')
  assert.equal(vars['--chat-size'], '16px')
  assert.equal(vars['--code-size'], '14px')
})

test('keeps old chat sizes, saves independent type settings and identifies presets after reopening', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const settings = createWorkbenchSettings(db)
    settings.save({ chatSize: 18, sendKey: 'enter', terminalSize: 16 })
    const previous = { ...typePresets.relay, ...settings.read() }
    assert.equal(previous.chatSize, 18)
    assert.equal(matchingPreset(previous), 'custom')
    for (const [name, preset] of Object.entries(typePresets)) {
      settings.save(preset)
      const saved = createWorkbenchSettings(db).read()
      assert.equal(matchingPreset(saved), name)
      assert.equal(saved.sendKey, 'enter')
      assert.equal(saved.terminalSize, 16)
    }
    const custom = settings.save({ uiSize: 16, chatFont: 'Microsoft YaHei', codeFont: 'Courier New' })
    assert.equal(matchingPreset(custom), 'custom')
    assert.equal(custom.codeSize, 11)
    for (const invalid of [{ uiFont: 'unknown' }, { uiSize: 22 }, { chatFont: 'url(x)' },
      { codeFont: 'Georgia' }, { codeSize: '12' }]) {
      assert.throws(() => settings.save({ chatSize: 16, ...invalid }), /无效/)
      assert.deepEqual(settings.read(), custom)
    }
  } finally { db.close() }
})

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

test('keeps tool and task presets across restarts and validates the whole save before writing', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const saved = { presetTask:'review', presetAgent:'Claude', terminalSize:16, terminalLines:500,
      previewZoom:125, sendKey:'enter', suggestions:false, chatSize:18 }
    const settings = createWorkbenchSettings(db)
    settings.save(saved)
    settings.save({reworkLimit:1})
    for (const value of [{presetTask:'write'},{presetAgent:'other'},{terminalSize:99},{terminalLines:-1},
      {previewZoom:0},{sendKey:'bad'},{suggestions:'true'},{chatSize:'18'},{model:'other'}]) {
      assert.throws(()=>settings.save({defaultMode:'write',...value}))
    }
    assert.deepEqual(createWorkbenchSettings(db).read(),{...saved,defaultMode:'review',collapseSteps:false,reworkLimit:1})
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
