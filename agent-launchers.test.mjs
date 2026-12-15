import test from 'node:test'
import assert from 'node:assert/strict'
import { codexStoreUpdate, nativeRelease } from './agent-launchers.mjs'

test('native release comparison uses fixed Windows feeds and never accesses installer URLs', async () => {
  const seen = []
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error')
    seen.push(url)
    const body = url.endsWith('.yml') ? 'version: 0.3.0-rc.2\r\npath: ignored\r\n' :
      JSON.stringify({version:'1.5.31', url:'https://example.invalid/untrusted'})
    return new Response(body)
  }
  assert.equal((await nativeRelease('dsh', request)).version, '0.3.0-rc.2')
  assert.equal((await nativeRelease('antigravity', request)).version, '1.5.31')
  await assert.rejects(nativeRelease('https://example.invalid/', request))
  assert.deepEqual(seen, ['https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml',
    'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json'])
  for (const content of ['version: bad', 'version: 0.1.2\nversion: 0.1.3', 'x'.repeat(65537)])
    await assert.rejects(nativeRelease('dsh', async () => new Response(content)))
  await assert.rejects(nativeRelease('antigravity', async () => new Response('{"version":["1.2.3"]}')))
  await assert.rejects(nativeRelease('antigravity', async () => new Response(null, {status:503})), /503/)
})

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
