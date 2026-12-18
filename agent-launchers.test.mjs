import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexStoreUpdate, nativeRelease, probeAgentLaunchers, createAgentInstaller, launcherVersion } from './agent-launchers.mjs'

test('version probes accept supported banners and avoid binding another agent',()=>{
  assert.equal(launcherVersion('codex','Warning\ncodex-cli 0.178.0-alpha.5'),'0.178.0-alpha.5')
  assert.equal(launcherVersion('claude','2.1.136 (Claude Code)'),'2.1.136')
  assert.equal(launcherVersion('antigravity','agy v1.5.14'),'1.5.14')
  assert.equal(launcherVersion('dsh','dsh 0.2.1-rc.2'),'0.2.1-rc.2')
  assert.equal(launcherVersion('codex','claude 2.1.136'),null)
  assert.equal(launcherVersion('codex','codex-cli 2.1.136oops'),null)
})
import {readInstallStatus} from './packaging/installed-agents.mjs'

test('lost installer status responses retry the same read but never replay an install or ignore an explicit failure',async()=>{
  const requests=[]
  const lost=()=>new TypeError('fetch failed',{cause:{code:'UND_ERR_SOCKET'}})
  const poll=async(path,data)=>{
    requests.push([path,data])
    if(requests.length<3)throw lost()
    return {...data,status:'done'}
  }
  assert.equal((await readInstallStatus(poll,'claude','test-id')).status,'done')
  assert.deepEqual(requests,Array(3).fill(['agents/install-status',{agent:'claude',id:'test-id'}]))
  let failures=0
  await assert.rejects(readInstallStatus(async()=>{failures++;throw Error('explicit failure')},'claude','test-id'),/explicit failure/)
  assert.equal(failures,1)
  await assert.rejects(readInstallStatus(async()=>({agent:'claude',id:'other'}),'claude','test-id'),/Unexpected installation job/)
  let disconnected=0
  await assert.rejects(readInstallStatus(async()=>{disconnected++;throw lost()},'claude','test-id'),/fetch failed/)
  assert.equal(disconnected,3)
})

test('the same install survives client reconnects, holds the upgrade lock and allows retry after failure',async()=>{
  const attempts=[]
  const installer=createAgentInstaller('isolated',(agent,version,folder)=>new Promise((accept,reject)=>{
    attempts.push({agent,version,folder,accept,reject})
  }))
  const start=()=>installer.start('dsh','0.3.0-rc.2')
  assert.throws(()=>installer.start('other','1.2.3'))
  assert.throws(()=>installer.start('dsh','--invalid'))
  assert.equal(installer.busy(),false)
  const first=start()
  assert.equal(installer.busy(),true)
  assert.throws(()=>installer.start('dsh','0.3.0'),/另一个版本/)
  assert.throws(()=>installer.status('codex',first.view.id))
  await Promise.resolve()
  assert.equal(start().view.id,first.view.id)
  assert.equal(attempts.length,1)
  assert.equal(attempts[0].folder,'isolated')
  assert.equal(installer.status('dsh',first.view.id).status,'installing')
  const other=installer.start('claude','2.1.347')
  attempts[0].reject(Object.assign(Error('private error'),{code:'EPERM'}))
  await first.done
  assert.equal(installer.busy(),true)
  assert.equal(installer.status('dsh').status,'failed')
  assert.doesNotMatch(installer.status('dsh').error,/private/)
  attempts[1].accept()
  await other.done
  assert.equal(installer.busy(),false)
  const retry=start()
  assert.notEqual(first.view.id,retry.view.id)
  assert.throws(()=>installer.status('dsh',first.view.id))
  await Promise.resolve()
  attempts[2].accept()
  await retry.done
  assert.equal(installer.status('dsh',retry.view.id).status,'done')
  assert.equal(installer.busy(),false)
})

test('first scan finds one managed CLI and never replaces an existing or broken selection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-cli-scan-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  function install(folder, version, name = '@deepseek-ai/dsh') {
    const pkg = join(root, 'dsh', folder, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(pkg, { recursive:true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, bin:{ dsh:'entry.mjs' } }))
    const file = join(pkg, 'entry.mjs')
    writeFileSync(file, 'console.log(' + JSON.stringify(version) + ')')
    return file
  }
  const scan = (...files) => probeAgentLaunchers('dsh', files.map(file => ({file,kind:'node'})), root)
  install('.install-temp', '1.0.0')
  install('1.1.0', '1.1.0', 'other')
  install('1.2.0', '1.2.1')
  assert.equal((await scan()).status, 'missing')
  const first = install('1.3.0-rc.2', '1.3.0-rc.2')
  assert.deepEqual(await scan(), {agent:'dsh', status:'configured', kind:'node', file:first, version:'1.3.0-rc.2'})
  const bad = join(root, 'missing.mjs')
  assert.deepEqual(await scan(bad), {agent:'dsh', status:'unverified', file:bad})
  const external = join(root,'external.mjs')
  writeFileSync(external, "console.log('1.0.0')")
  assert.equal((await scan(external)).file, external)
  install('1.4.0-workbench-a1b2c3d4', '1.4.0')
  assert.deepEqual(await scan(), {agent:'dsh', status:'choose'})
  assert.equal((await scan(first)).file, first)
})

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
