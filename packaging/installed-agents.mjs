import assert from 'node:assert/strict'
import {copyFileSync, mkdirSync, readFileSync, readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join, resolve, sep} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

// Run only on an ephemeral Windows host. Do not pass account, CI, package
// manager or WORKBENCH_* launcher variables to the desktop or its children.
export function cleanAgentEnvironment(data,port) {
  assert.equal(process.platform,'win32')
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
  const system=process.env.SystemRoot
  const home=join(data,'profile')
  const temp=join(data,'tmp')
  const local=join(home,'AppData','Local')
  const roaming=join(home,'AppData','Roaming')
  for(const path of [temp,local,roaming])mkdirSync(path,{recursive:true})
  return {
    SystemRoot:system,windir:system,ComSpec:process.env.ComSpec,PATHEXT:process.env.PATHEXT,
    PATH:[join(system,'System32'),system,join(system,'System32','WindowsPowerShell','v1.0')].join(';'),
    OS:'Windows_NT',PROCESSOR_ARCHITECTURE:'AMD64',TEMP:temp,TMP:temp,
    USERPROFILE:home,HOME:home,LOCALAPPDATA:local,APPDATA:roaming,
    NPM_CONFIG_USERCONFIG:join(home,'empty.npmrc'),NPM_CONFIG_CACHE:join(temp,'npm-cache'),
    NPM_CONFIG_FETCH_TIMEOUT:'45000',NPM_CONFIG_FETCH_RETRIES:'2',NPM_CONFIG_FETCH_RETRY_MINTIMEOUT:'1500',
    CI:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',
    WORKBENCH_DATA:data,WORKBENCH_PORT:port,WORKBENCH_CC_SWITCH_DB:join(data,'empty.db')
  }
}

// Report only npm operation counts, never paths, registry URLs or credentials.
function downloadProgress(env) {
  try {
    const dir=join(env.NPM_CONFIG_CACHE,'_logs')
    const file=readdirSync(dir).filter(f=>f.endsWith('.log')).sort().at(-1)
    const text=readFileSync(join(dir,file),'utf8')
    return {requests:(text.match(/http fetch/g)||[]).length,installSteps:(text.match(/info run/g)||[]).length}
  } catch { return {} }
}

// Poll a single job. Only a lost response may be retried, never installation
// or an explicit failure returned by the workbench.
export async function readInstallStatus(api,agent,id) {
  for(let attempt=1; ; attempt++){
    try {
      const job=await api('agents/install-status',{agent,id})
      assert.equal(job.id,id,'Unexpected installation job')
      assert.equal(job.agent,agent,'Unexpected installation agent')
      return job
    }catch(error){
      const reason=error.cause?.code
      if(attempt>=3||!['UND_ERR_SOCKET','ECONNRESET','EPIPE'].includes(reason))throw error
      console.log(agent,'retry status',attempt,reason)
      await delay(250*attempt)
    }
  }
}

export async function verifyInstalledAgents({data,env,api,restart}) {
  const names=['codex','claude','dsh','antigravity']
  const initial=await api('agents/scan',{})
  for(const name of names)assert.equal(initial.find(r=>r.agent===name)?.status,'missing',name+' already present')
  console.log('Empty profile: no launchers, no overrides, no system Node on PATH')
  const agySource=resolve(process.env.RUNNER_TEMP,'relay-agy.exe')
  const expected='3908c615d207cade5a119d94c91dfd00de7e23013fffa5fc7892911991de0fe9a24bd4b0a68a191fdf0cc510d44eb03dfd1ddd801973ee62bc5218986782a65f'
  assert.equal(createHash('sha512').update(readFileSync(agySource)).digest('hex'),expected)
  const folder=join(env.LOCALAPPDATA,'agy','bin')
  mkdirSync(folder,{recursive:true})
  copyFileSync(agySource,join(folder,'agy.exe'))
  const expectedLaunchers={antigravity:{version:'1.5.31',file:join(folder,'agy.exe')}}
  for (const agent of names.slice(0,3)) {
    const {name,version}=await api('agents/package',{agent})
    console.log('Installing',name,version)
    const request={agent,version,background:true}
    let job=await api('agents/install',request)
    assert.equal(job.status,'installing')
    assert.equal((await api('agents/install',request)).id,job.id)
    assert.equal((await api('agents')).find(r=>r.agent===agent).installation.id,job.id)
    for(let poll=1; job.status==='installing'; poll++){
      assert.ok(poll<=330,'Installation exceeded server time limit')
      await delay(2000)
      job=await readInstallStatus(api,agent,job.id)
      if(poll%15===0||job.status!=='installing')console.log(agent,job.status,Math.round((Date.now()-job.started)/1000),'seconds',downloadProgress(env))
    }
    assert.equal(job.status,'done',job.error)
    const versions=await api('agents/versions',{agent})
    assert.equal(versions.length,1)
    const [row]=versions
    assert.equal(row.version,version)
    assert.ok(row.selectable && !row.current)
    assert.ok(row.file.startsWith(join(data,'managed-runtimes',agent,version)+sep))
    expectedLaunchers[agent]=row
  }
  const check=rows=>{
    for (const agent of names) {
      const row=rows.find(r=>r.agent===agent)
      assert.equal(row.status,'configured',agent)
      assert.equal(row.launcher.available,true)
      assert.equal(row.file,expectedLaunchers[agent].file)
      assert.equal(row.version,expectedLaunchers[agent].version)
      assert.equal(row.connection.status,'unverified')
      assert.equal(row.route.id,'native')
      assert.ok(row.capabilities && row.contextProfile)
    }
  }
  check(await api('agents/scan',{}))
  await restart()
  check(await api('agents'))
  check(await api('agents/scan',{}))
  console.log('Installed CLI check OK',names.map(a=>a+' '+expectedLaunchers[a].version).join(', '),
    'real launcher scan and restart, no login or model requests')
}
