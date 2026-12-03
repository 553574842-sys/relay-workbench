import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const agents = {
  codex: { folder: '.codex', env: 'CODEX_HOME', file: 'hooks.json', events: ['SessionStart', 'UserPromptSubmit', 'Stop', 'Interrupt', 'SessionEnd'] },
  claude: { folder: '.claude', env: 'CLAUDE_CONFIG_DIR', file: 'settings.json', events: ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'] },
}
const hookLabel = 'Relay Workbench · 外部任务发现'
const recordName = /^[a-f\d]{64}\.json$/
const validStates = new Set(['idle', 'running', 'stopped', 'closed'])
const unknownAfter = 30 * 60 * 1000

function configFile(agent) {
  if (!Object.hasOwn(agents, agent)) throw Error('这个 Agent 暂不支持外部任务发现。')
  const { folder, env, file } = agents[agent]
  return join(process.env[env] || join(homedir(), folder), file)
}

function readConfig(path) {
  try {
    const raw = readFileSync(path, 'utf8')
    const value = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (value.hooks !== undefined && (!value.hooks || typeof value.hooks !== 'object' || Array.isArray(value.hooks)))) {
      throw Error('Invalid hook settings')
    }
    return { raw, value }
  } catch (error) {
    if (error.code === 'ENOENT') return { raw: null, value: {} }
    throw Error('无法读取现有 Agent 设置，请先检查 JSON 格式。')
  }
}

function hookCommand(agent, helper, directory) {
  const args = [process.execPath, helper, agent, directory]
  if (process.platform !== 'win32') return args.map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ')
  const quoted = args.map(value => "'" + value.replaceAll("'", "''") + "'").join(' ')
  // One command works from Git Bash and PowerShell. Preserve Unicode JSON on stdin.
  const script = '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);' +
    '$OutputEncoding=[Text.UTF8Encoding]::new($false);' +
    '$relayEvent=[Console]::In.ReadToEnd();$relayEvent | & ' + quoted
  return 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64')
}

function atomicWrite(path, content) {
  const temp = path + '.relay-workbench-' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, content, { flag: 'wx' })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

export function externalTaskDiscovery(dataDir) {
  const root = resolve(dataDir, 'external-tasks')
  const directory = join(root, 'events')
  const helper = join(root, 'relay-external-task-hook.mjs')

  function enabled(agent) {
    const config = readConfig(configFile(agent)).value
    return agents[agent].events.every(event => config.hooks?.[event]?.some?.(group =>
      group?.hooks?.some?.(hook => hook?.statusMessage === hookLabel)))
  }

  function enable(agent) {
    const path = configFile(agent)
    const { raw, value } = readConfig(path)
    value.hooks ??= {}
    const command = hookCommand(agent, helper, directory)
    for (const event of agents[agent].events) {
      const original = value.hooks[event] ?? []
      if (!Array.isArray(original) || original.some(group => !group || !Array.isArray(group.hooks))) {
        throw Error('Agent 的现有 Hook 格式无法安全合并。')
      }
      const groups = original.flatMap(group => {
        const hooks = group.hooks.filter(hook => hook?.statusMessage !== hookLabel)
        return hooks.length === group.hooks.length ? [group] : hooks.length ? [{ ...group, hooks }] : []
      })
      value.hooks[event] = [...groups, { hooks: [{ type: 'command', command, timeout: 4, statusMessage: hookLabel }] }]
    }
    mkdirSync(root, { recursive: true })
    atomicWrite(helper, readFileSync(new URL('./external-task-hook.mjs', import.meta.url)))
    const formatted = JSON.stringify(value, null, 2) + '\n'
    if (raw !== formatted) {
      mkdirSync(dirname(path), { recursive: true })
      if (raw !== null) writeFileSync(path + '.relay-workbench-backup-' + Date.now(), raw, { flag: 'wx' })
      atomicWrite(path, formatted)
    }
  }

  function readRecord(file) {
    try {
      const record = JSON.parse(readFileSync(join(directory, file), 'utf8'))
      if (record.id + '.json' === file && Object.hasOwn(agents, record.agent) && typeof record.cwd === 'string' &&
          typeof record.project === 'string' && isAbsolute(record.cwd) && isAbsolute(record.project) &&
          Number.isFinite(record.updatedAt) && validStates.has(record.state)) return record
    } catch {}
  }

  function scan() {
    let files
    try { files = readdirSync(directory).filter(name => recordName.test(name)) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      files = []
    }
    const records = files.map(readRecord).filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 50).map(record => ({
        ...record, state: record.state === 'running' && Date.now() - record.updatedAt > unknownAfter ? 'unknown' : record.state,
      }))
    const setup = Object.keys(agents).map(agent => {
      try { return { agent, configured: enabled(agent) } }
      catch (error) { return { agent, configured: false, error: error.message } }
    })
    return { records, setup }
  }

  async function open(id) {
    if (typeof id !== 'string' || !recordName.test(id + '.json')) throw Error('找不到这条外部任务。')
    const record = readRecord(id + '.json')
    if (!record) throw Error('找不到这条外部任务。')
    const project = realpathSync(record.project)
    if (!statSync(project).isDirectory()) throw Error('项目目录不可用。')
    if (process.platform !== 'win32') throw Error('此版本仅支持在 Windows 打开目录。')
    const processHandle = spawn('explorer.exe', [project], { detached: true, stdio: 'ignore' })
    await once(processHandle, 'spawn')
    processHandle.unref()
  }

  return { scan, enable, open }
}
