import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, delimiter, dirname, extname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const windows = process.platform === 'win32'
const exec = promisify(execFile)
const commands = { codex: 'codex', dsh: 'dsh', claude: 'claude', antigravity: 'agy', grokbot: 'Grok Bot' }
const overrides = { codex: 'WORKBENCH_CODEX', dsh: 'WORKBENCH_DSH', claude: 'WORKBENCH_CLAUDE', antigravity: 'WORKBENCH_AGY', grokbot: 'WORKBENCH_GROKBOT' }
const npmPackages = {
  codex: '@openai/codex', claude: '@anthropic-ai/claude-code', dsh: '@deepseek-ai/dsh',
}
const versionsPattern = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i
const launcherKinds = new Set(['binary', 'node', 'dsh-desktop'])
const dshExecutable = 'DeepSeek Harness.exe'
const workbenchAgy = fileURLToPath(new URL('../../work/agent-workbench-runtime/agy.exe', import.meta.url))
const configured = new Map()

function environmentPath(variable, ...parts) {
  return process.env[variable] && join(process.env[variable], ...parts)
}

function isFile(path) {
  try { return !!path && statSync(path).isFile() } catch { return false }
}

function dshArchive(file) {
  return join(dirname(file), 'resources', 'app.asar')
}

function fileLauncher(name, file) {
  if (!file || !isAbsolute(file) || !isFile(file)) return null
  file = normalize(file)
  const extension = extname(file).toLowerCase()
  if (windows && name === 'dsh' && basename(file).toLowerCase() === dshExecutable.toLowerCase()) {
    return isFile(dshArchive(file)) ? { file, kind: 'dsh-desktop' } : null
  }
  if (['.js', '.cjs', '.mjs'].includes(extension)) return { file, kind: 'node' }
  return !windows || extension === '.exe' ? { file, kind: 'binary' } : null
}

function pathFolders() {
  return (process.env.PATH || '').split(delimiter)
    .map(folder => folder.trim().replace(/^"|"$/g, ''))
    .filter(isAbsolute)
}

function pathLaunchers(name, command = commands[name]) {
  const file = windows && !extname(command) ? command + '.exe' : command
  return pathFolders().map(folder => fileLauncher(name, join(folder, file))).filter(Boolean)
}

function npmLauncher(name, folder, managedVersion) {
  const packageName = npmPackages[name]
  if (!folder || !packageName) return null
  const root = join(folder, 'node_modules', packageName)
  try {
    const { bin, name: declared, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (declared !== packageName || (managedVersion && version !== managedVersion)) return null
    const target = typeof bin === 'string' ? bin : bin?.[commands[name]]
    if (typeof target !== 'string' || isAbsolute(target)) return null
    const file = join(root, target)
    const within = relative(root, file)
    if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return null
    return fileLauncher(name, file)
  } catch {
    return null
  }
}

export function defaultDshDesktop() {
  return windows && !process.env.WORKBENCH_EXE ? fileLauncher('dsh', 'D:/Deepseek_Harness/' + dshExecutable) : null
}

function knownInstallations(name, registered = {}) {
  const bin = join(homedir(), '.local', 'bin', commands[name] + (windows ? '.exe' : ''))
  if (name === 'codex') return [
    process.env.CODEX_APP_RUNTIME_CLI_PATH,
    ...(registered.codex || []).map(folder => join(folder, 'app', 'resources', 'codex.exe')),
    bin,
  ]
  if (name === 'claude') return [
    environmentPath('APPDATA', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    environmentPath('LOCALAPPDATA', 'Programs', 'Claude Code', 'claude.exe'),
    bin,
  ]
  if (name === 'antigravity') return [
    !process.env.WORKBENCH_EXE && workbenchAgy,
    environmentPath('LOCALAPPDATA', 'agy', 'bin', 'agy.exe'), bin,
    join(homedir(), '.agy', 'bin', 'agy.exe'),
    environmentPath('LOCALAPPDATA', 'Programs', 'Antigravity', 'resources', 'bin', 'agy.exe'),
  ]
  if (name === 'grokbot') return windows ? [
    registered.grokbot,
    !process.env.WORKBENCH_EXE && 'D:/Grok_bot/Grok Bot/Grok Bot.exe',
    environmentPath('LOCALAPPDATA', 'Programs', 'Grok Bot', 'Grok Bot.exe'),
    environmentPath('ProgramFiles', 'Grok Bot', 'Grok Bot.exe'),
  ] : []
  return windows ? [
    ...(registered.dsh || []).map(folder => join(folder, dshExecutable)),
    defaultDshDesktop()?.file,
    environmentPath('LOCALAPPDATA', 'Programs', 'DeepSeek Harness', dshExecutable),
    environmentPath('ProgramFiles', 'DeepSeek Harness', dshExecutable),
    environmentPath('ProgramFiles(x86)', 'DeepSeek Harness', dshExecutable),
    bin,
  ] : [bin]
}

function explicitLauncher(name) {
  const value = process.env[overrides[name]]?.trim()
  if (!value) return null
  const file = value.replace(/^"|"$/g, '')
  if (isAbsolute(file)) {
    return fileLauncher(name, file) ||
      (windows && /\.(?:cmd|ps1)$/i.test(file) && npmLauncher(name, dirname(file))) ||
      { file, kind: 'binary' }
  }
  return file === basename(file) ? pathLaunchers(name, file)[0] || { file, kind: 'binary' } : { file, kind: 'binary' }
}

export function loadAgentLaunchers(rows) {
  configured.clear()
  for (const { agent, file, kind } of rows) {
    if (Object.hasOwn(commands, agent) && launcherKinds.has(kind) && isAbsolute(file)) configured.set(agent, { file, kind })
  }
}

export function agentLauncher(name) {
  const saved = configured.get(name)
  return explicitLauncher(name) ||
    saved ||
    knownInstallations(name).map(file => fileLauncher(name, file)).find(Boolean) ||
    pathLaunchers(name)[0] ||
    { file: commands[name], kind: 'binary' }
}

export function launcherAvailable(name, launcher) {
  return fileLauncher(name, launcher.file)?.kind === launcher.kind
}

export function spawnAgent(launcher, args, options) {
  const env = { ...process.env, ...options.env, RELAY_WORKBENCH_MANAGED: '1' }
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
  if (launcher.kind === 'dsh-desktop') {
    env.ELECTRON_RUN_AS_NODE = '1'
    const entry = join(dshArchive(launcher.file), 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    return spawn(launcher.file, ['--expose-internals', entry, ...args], { ...options, env })
  }
  const node = launcher.kind === 'node'
  return spawn(node ? process.execPath : launcher.file, node ? [launcher.file, ...args] : args, { ...options, env })
}

async function windowsInstallations() {
  if (!windows) return {}
  const powershell = environmentPath('SystemRoot', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') || 'powershell.exe'
  const script = `
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $codex = @(Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | ForEach-Object InstallLocation)
    $keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
      'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
      'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
    $dsh = @(Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -like 'DeepSeek Harness*' } |
      Select-Object InstallLocation, DisplayIcon)
    $handler = Get-Item -LiteralPath 'Registry::HKEY_CLASSES_ROOT\\grokbot\\shell\\open\\command' -ErrorAction SilentlyContinue
    $grokbot = if ($handler) { $handler.GetValue('') }
    [PSCustomObject]@{ codex = $codex; dsh = $dsh; grokbot = $grokbot } | ConvertTo-Json -Compress
  `
  try {
    const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { timeout: 10000, windowsHide: true, maxBuffer: 65536 })
    const data = JSON.parse(stdout)
    const codex = data.codex.filter(folder => typeof folder === 'string' && isAbsolute(folder))
    const dsh = data.dsh.flatMap(({ InstallLocation, DisplayIcon }) => {
      const folder = InstallLocation?.trim().replace(/^"|"$/g, '')
      const icon = DisplayIcon?.trim().replace(/,\s*-?\d+$/, '').replace(/^"|"$/g, '')
      return [folder, icon && basename(icon).toLowerCase() === dshExecutable.toLowerCase() ? dirname(icon) : null]
    }).filter(path => path && isAbsolute(path))
    const grokbot = /^"([^"]+\.exe)"\s+--\s+"%1"\s*$/i.exec(data.grokbot || '')?.[1]
    return { codex, dsh, grokbot }
  } catch {
    return {}
  }
}

export function launcherVersion(name, output) {
  // A different agent's banner must not validate a renamed or stale launcher.
  const names = {codex:/^codex(?:-cli)?$/i,claude:/^claude(?: code)?$/i,dsh:/^dsh$/i,antigravity:/^(?:agy|antigravity)$/i}
  for (const line of output.split(/\r?\n/)) {
    const match = /^(?:(codex(?:-cli)?|claude(?: code)?|dsh|agy|antigravity)\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$)/i.exec(line.trim())
    if (match && (!match[1] || names[name]?.test(match[1]))) return match[2]
  }
  return null
}

async function versionOf(name, launcher) {
  if (!launcherAvailable(name, launcher)) return null
  if (name === 'grokbot') {
    if (!windows || launcher.kind !== 'binary') return null
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$file = Get-Item -LiteralPath $env:RELAY_GROKBOT_CHECK; if ($file.VersionInfo.ProductName -eq "Grok Bot") { $file.VersionInfo.FileVersion }'],
    { env: { ...process.env, RELAY_GROKBOT_CHECK: launcher.file }, windowsHide: true, timeout: 8000 })
    return /\b\d+\.\d+\.\d+\b/.exec(stdout)?.[0] || null
  }
  return new Promise(resolve => {
    const child = spawnAgent(launcher, ['--version'], {
      windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
      env: name === 'antigravity' ? { AGY_CLI_DISABLE_AUTO_UPDATE: '1' } : {},
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(0, 4096) })
    }
    child.once('error', () => {})
    child.once('close', code => {
      resolve(code === 0 ? launcherVersion(name, output) : null)
    })
  })
}

function installedLaunchers(agent, registered) {
  const npmFolders = [...new Set([environmentPath('APPDATA', 'npm'), process.env.NPM_CONFIG_PREFIX,
    join(homedir(), '.npm-global'), ...pathFolders()].filter(folder => folder && isAbsolute(folder)))]
  return [
    ...knownInstallations(agent, registered).map(file => fileLauncher(agent, file)),
    ...pathLaunchers(agent),
    ...npmFolders.map(folder => npmLauncher(agent, folder)),
  ].filter(Boolean)
}

const pathKey = file => windows ? file.toLowerCase() : file

// Store updates move the CLI. Only follow a new registration in the same package
// family and architecture, never a similarly named binary from PATH or npm.
export function codexStoreUpdate(file, folders) {
  const pattern = /^([a-z]:\\[^\\]+\\WindowsApps\\OpenAI\.Codex_)\d+\.\d+\.\d+\.\d+(_(?:x64|arm64|x86)__[a-z0-9]{13}\\app\\resources\\codex\.exe)$/i
  const family = path => path.toLowerCase().replace(/_\d+\.\d+\.\d+\.\d+_/, '_')
  if (!pattern.test(file)) return null
  const paths = folders.map(folder => folder + '\\app\\resources\\codex.exe')
    .filter(path => pattern.test(path) && family(path) === family(file) && path.toLowerCase() !== file.toLowerCase())
  return paths.length === 1 ? paths[0] : null
}

export async function repairCodexLauncher(db) {
  if (!windows || explicitLauncher('codex')) return false
  const saved = db.prepare("SELECT file FROM agent_launchers WHERE agent='codex' AND kind='binary'").get()
  if (!saved || !/\\WindowsApps\\OpenAI\.Codex_/i.test(saved.file)) return false
  try { statSync(saved.file); return false } catch (error) { if (error.code !== 'ENOENT') return false }
  const registered = await windowsInstallations()
  const file = codexStoreUpdate(saved.file, registered.codex || [])
  const launcher = fileLauncher('codex', file)
  if (!launcher) return false
  const version = await versionOf('codex', launcher).catch(() => null)
  if (!version || !isFile(file) || isFile(saved.file)) return false
  return Boolean(db.prepare("UPDATE agent_launchers SET file=?,version=? WHERE agent='codex' AND kind='binary' AND file=?")
    .run(file, version, saved.file).changes)
}

function managedLaunchers(agent, folder) {
  if (agent === 'antigravity' && folder && windows)
    return [fileLauncher(agent, join(folder, 'antigravity', 'agy.exe'))].filter(Boolean)
  if (!folder || !npmPackages[agent]) return []
  const path = join(folder, agent)
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory() && versionsPattern.test(entry.name))
      .map(entry => npmLauncher(agent, join(path, entry.name), entry.name.replace(/-workbench-[a-f0-9]{8}$/, ''))).filter(Boolean)
  } catch { return [] }
}

export async function inspectAgentVersions(agent, managedFolder) {
  if (!Object.hasOwn(commands, agent)) throw Error('未知 Agent。')
  const override = explicitLauncher(agent)
  const selected = override || configured.get(agent)
  const registered = await windowsInstallations()
  const paths = [selected, ...installedLaunchers(agent, registered), ...managedLaunchers(agent, managedFolder)].filter(Boolean)
  const unique = new Map(paths.map(item => [pathKey(item.file), item]))
  const versions = await Promise.all([...unique.values()].map(async item => {
    const version = await versionOf(agent, item).catch(() => null)
    const current = Boolean(selected && pathKey(item.file) === pathKey(selected.file))
    return { ...item, version, current, selectable: !override && Boolean(version) }
  }))
  return versions
}

// Query only a fixed public feed on demand. Never follow installer URLs or run an updater here.
export async function nativeRelease(agent, request = fetch) {
  if (agent !== 'dsh' && agent !== 'antigravity') throw Error('不支持此原生程序。')
  const desktop = agent === 'dsh'
  const url = desktop ? 'https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml' :
    'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json'
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(10000) })
    .catch(() => { throw Error('未能连接官方版本源，请稍后重试。') })
  if (!response.ok) throw Error('官方版本源返回 ' + response.status + '。')
  const chunks = []
  let length = 0
  for await (const chunk of response.body || []) {
    if ((length += chunk.byteLength) > 65536) throw Error('官方版本信息过大。')
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks).toString('utf8')
  let version
  if (desktop) {
    const fields = [...body.matchAll(/^version:[ \t]*([^\r\n]+)$/gm)]
    if (fields.length === 1) version = fields[0][1].trim()
  } else {
    try { version = JSON.parse(body).version } catch {}
  }
  if (typeof version !== 'string' || version.length > 80 || !versionsPattern.test(version))
    throw Error('官方版本信息无效。')
  return { version, source: desktop ? 'DSH 桌面版 · stable' : 'Antigravity CLI · Windows x64' }
}

export async function checkNativeRelease(agent) {
  if (!windows || process.arch !== 'x64') throw Error('此检查仅适用于 Windows x64。')
  if (agent !== 'dsh' && agent !== 'antigravity') throw Error('不支持此原生程序。')
  const launcher = agentLauncher(agent)
  if (!launcherAvailable(agent, launcher)) throw Error('请先检测已安装的程序。')
  if (agent === 'dsh' && launcher.kind !== 'dsh-desktop') throw Error('当前使用 DSH 命令行版，请检查 npm 发布版。')
  if (agent === 'antigravity' && (launcher.kind !== 'binary' || basename(launcher.file).toLowerCase() !== 'agy.exe'))
    throw Error('当前启动程序不是 agy.exe，请从官方入口核对。')
  const current = await versionOf(agent, launcher)
  if (!current) throw Error('无法读取当前版本。')
  const release = await nativeRelease(agent)
  const selected = agentLauncher(agent)
  if (selected.file !== launcher.file || selected.kind !== launcher.kind) throw Error('启动程序已变化，请重新检查。')
  return { ...release, current, file: launcher.file }
}

export async function latestAgentPackage(agent) {
  const name = Object.hasOwn(npmPackages, agent) && npmPackages[agent]
  if (!name) throw Error('这个 Agent 使用官方安装程序。')
  const response = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name) + '/latest', {
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw Error('无法读取官方 npm 发布版本。')
  const manifest = await response.json()
  if (manifest.name !== name || !versionsPattern.test(manifest.version)) throw Error('官方包返回的版本信息无效。')
  return { name, version: manifest.version }
}

export async function installAgentPackage(agent, version, folder) {
  const manifest = await latestAgentPackage(agent)
  if (manifest.version !== version) throw Error('发布版本已更新，请重新检查后再安装。')
  const root = join(folder, agent)
  const preferred = join(root, version)
  const existing = npmLauncher(agent, preferred, version)
  if (existing && await versionOf(agent, existing) === version) return
  const target = existsSync(preferred) ? join(root, version + '-workbench-' + randomUUID().slice(0, 8)) : preferred
  if (process.platform === 'win32' && !isFile(join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'))) {
    throw Error('当前 Node 安装未提供 npm，请先使用官方安装入口。')
  }
  mkdirSync(root, { recursive: true })
  const staging = mkdtempSync(join(root, '.install-'))
  const args = ['install', '--prefix', staging, '--registry=https://registry.npmjs.org',
    '--no-audit', '--no-fund', '--save-exact', manifest.name + '@' + version]
  const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  try {
    await exec(isFile(npm) ? process.execPath : 'npm', isFile(npm) ? [npm, ...args] : args, { windowsHide: true, timeout: 600000 })
  } catch (error) {
    const code = /(?:npm (?:error|ERR!) code )([A-Z][A-Z0-9_]{1,35})\b/i.exec(error.stderr || '')?.[1]
    const reason = error.killed ? '安装超过 10 分钟' : code
    throw Error('npm 安装未成功。当前使用的版本保持原样。' + (reason ? '（' + reason + '）' : ''))
  }
  const installed = npmLauncher(agent, staging, version)
  if (!installed || await versionOf(agent, installed) !== version) throw Error('已下载的启动程序未通过版本检查。')
  renameSync(staging, target)
}

// A desktop window can disconnect during a large download. Track a single
// job per agent, independently of the lifetime of the initiating HTTP request.
export function createAgentInstaller(folder, install = installAgentPackage) {
  const jobs = new Map()
  function start(agent, version) {
    if (!Object.hasOwn(npmPackages, agent) || typeof version !== 'string' ||
        version.length > 80 || !versionsPattern.test(version)) throw Error('请重新检查 Agent 发布版本。')
    const current = jobs.get(agent)
    if (current?.view.status === 'installing') {
      if (current.view.version !== version) throw Error('该 Agent 已在安装另一个版本。')
      return current
    }
    const view = { agent, version, id:randomUUID(), status:'installing', started:Date.now() }
    const done = Promise.resolve().then(() => install(agent, version, folder)).then(() => {
      view.status = 'done'
    }, error => {
      view.status = 'failed'
      view.error = error?.code || error?.cause ? '安装未完成，请检查网络和目录权限。' : error?.message || '安装未完成。'
    })
    const job = { view, done }
    jobs.set(agent, job)
    return job
  }
  function status(agent, id) {
    const view = jobs.get(agent)?.view
    if (id !== undefined && (!view || view.id !== id)) throw Error('安装记录已更新，请重新检测版本。')
    return view
  }
  return { start, status, busy:() => [...jobs.values()].some(job => job.view.status === 'installing') }
}

// Keep the existing launcher order. Only an otherwise empty first scan may
// adopt a managed runtime. An invalid saved path must not switch providers.
export async function probeAgentLaunchers(agent, candidates, managedFolder) {
  if (!candidates.length) {
    candidates = managedLaunchers(agent, managedFolder)
    if (candidates.length > 1) return { agent, status: 'choose' }
  }
  const tried = new Set()
  let failed
  for (const launcher of candidates) {
    const key = pathKey(launcher.file)
    if (tried.has(key)) continue
    tried.add(key)
    const version = await versionOf(agent, launcher).catch(() => null)
    if (version && isAbsolute(launcher.file)) return { agent, ...launcher, version, status: 'configured' }
    failed ||= launcher
  }
  return { agent, file: failed?.file, status: failed ? 'unverified' : 'missing' }
}

export async function discoverAgentLaunchers(managedFolder) {
  const registered = await windowsInstallations()
  return Promise.all(Object.keys(commands).map(agent => {
    const selected = explicitLauncher(agent) || configured.get(agent)
    return probeAgentLaunchers(agent, selected ? [selected] : installedLaunchers(agent, registered), managedFolder)
  }))
}
