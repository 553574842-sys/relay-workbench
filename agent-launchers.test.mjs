import test from 'node:test'
import assert from 'node:assert/strict'
import { codexStoreUpdate } from './agent-launchers.mjs'

test('a Store CLI update must be a unique registration with the original package family and architecture', () => {
  const old = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0'
  const current = old.replace('1201.5006', '1209.5187')
  const cli = '\\app\\resources\\codex.exe'
  assert.equal(codexStoreUpdate(old + cli, [current]), current + cli)
  assert.equal(codexStoreUpdate(old + cli, []), null)
  assert.equal(codexStoreUpdate(old + cli, [current, current.replace('5187','5190')]), null)
  for (const folder of [old, current.replace('x64','arm64'), current.replace('g0','xx'),
    current.replace('WindowsApps','other'), current.replace('OpenAI.Codex','Other.Codex')]) {
    assert.equal(codexStoreUpdate(old + cli, [folder]), null)
  }
  assert.equal(codexStoreUpdate('D:\\custom\\codex.exe', [current]), null)
})
