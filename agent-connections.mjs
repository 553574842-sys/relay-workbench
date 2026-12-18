import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { agentLauncher, launcherAvailable } from './agent-launchers.mjs'

const tokenPlan = 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'
const nativeLabels = {
  codex: 'Codex CLI 当前配置', claude: 'Claude Code CLI 当前配置',
  dsh: 'DeepSeek Harness ACP 当前配置', antigravity: 'Antigravity CLI 当前配置',
  grokbot: 'Grok Bot 桌面应用',
}
const claudeVariables = /^(?:ANTHROPIC_|CLAUDE_CODE_(?:OAUTH_TOKEN|USE_|SUBAGENT_MODEL|MAX_CONTEXT_TOKENS)|CLAUDE_CONFIG_DIR$|AWS_PROFILE$)/i
const nativeVariables = {
  codex: /^(?:CODEX_HOME$|OPENAI_|CODEX_API_KEY$)/i,
  claude: claudeVariables,
  dsh: /^(?:DSH_|DEEPSEEK_)/i,
  antigravity: /^(?:AGY_|GEMINI_|GOOGLE_(?:API_KEY|APPLICATION_CREDENTIALS)|ANTIGRAVITY_)/i,
}
const modelName = /^[\w.:[\]/-]{1,120}$/
const idPattern = /^[a-z\d._-]{1,100}$/i
const validModel = value => typeof value === 'string' && modelName.test(value)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function changeMarker(file) {
  try {
    const { size, mtimeMs, ino } = statSync(file)
    return [file, size, mtimeMs, ino]
  } catch (error) {
    return [file, error.code === 'ENOENT' ? null : 'unreadable']
  }
}

function configMarker(file, select) {
  try {
    // Some runtimes rewrite identical preferences on every launch.
    const bytes = readFileSync(file)
    if (select) {
      try { return [file, digest(select(bytes.toString('utf8')))] } catch { /* Track unknown formats conservatively. */ }
    }
    return [file, createHash('sha256').update(bytes).digest('hex')]
  } catch (error) {
    return [file, error.code === 'ENOENT' ? null : 'unreadable']
  }
}

function codexRouteSettings(contents) {
  const lines = []
  let section = ''
  for (const line of contents.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const heading = /^\s*\[{1,2}\s*(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))/.exec(line)
    if (heading) section = heading[1] || heading[2] || heading[3]
    if (section === 'model_providers' || section === 'profiles' || !section &&
      /^\s*(?:model|model_provider|profile|openai_base_url|chatgpt_base_url|forced_login_method|forced_chatgpt_workspace_id|cli_auth_credentials_store)\s*=/.test(line)) {
      if (line.trim() && !line.trimStart().startsWith('#')) lines.push(line.trim())
    }
  }
  return lines
}

function codexAuthIdentity(contents) {
  const auth = JSON.parse(contents.replace(/^\uFEFF/, ''))
  const account = auth.tokens?.account_id || auth.account_id
  let subject
  try {
    const payload = Buffer.from(auth.tokens?.id_token?.split('.')[1] || '', 'base64url').toString('utf8')
    subject = JSON.parse(payload).sub
  } catch { /* Some Codex login modes do not issue an ID token. */ }
  if (auth.auth_mode === 'chatgpt' && (account || subject)) return [auth.auth_mode, account, subject, auth.OPENAI_API_KEY]
  return auth
}

export class ConnectionError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

export function redactConnectionText(value, secrets = []) {
  let text = String(value || '')
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 8) text = text.split(secret).join('[已隐藏]')
  return text.replace(/\b(?:sk-(?:sp-)?[\w-]{10,}|Bearer\s+[\w.+=/-]{12,})\b/gi, '[已隐藏]')
}

function providerResetTime(message, at) {
  const timestamp = /(?:\breset(?:s)?\s+(?:at|on)\b|(?:重置|恢复)(?:时间|于|在))\s*[:：]?\s*(?:(\d{4})-)?(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(UTC|Z|[+-]\d{2}:?\d{2})(?![\w:])/i.exec(message)
  if (!timestamp) return undefined
  const [, year, month, day, hours, minutes, seconds = '00', zone] = timestamp
  const offset = /^(?:UTC|Z)$/i.test(zone) ? 'Z' : zone.includes(':') ? zone : zone.slice(0, 3) + ':' + zone.slice(3)
  const date = candidate => {
    const local = `${candidate}-${month}-${day}T${hours}:${minutes}:${seconds}`
    const utc = new Date(local + 'Z')
    return Number.isFinite(+utc) && utc.toISOString().slice(0, 19) === local ? new Date(local + offset) : new Date(NaN)
  }
  let inferred = at.getUTCFullYear()
  if (!year) {
    // The provider can omit the year in a monthly reset date over New Year.
    const months = Number(month) - 1 - at.getUTCMonth()
    if (months < -6) inferred++
    if (months > 6) inferred--
  }
  const reset = date(year || inferred)
  return Number.isFinite(+reset) ? reset.toISOString() : undefined
}

export function connectionFailure(error, connection, at = new Date()) {
  const raw = redactConnectionText(error?.message, connection?.secrets)
  const actionable = [
    ['model', /model.{0,40}(?:not exist|not found|not supported|unavailable|does not exist)|\b(?:model_not_found|invalid_model)\b|模型.{0,12}(?:不存在|不支持)/i, '模型不可用。请核对当前供应商支持的模型。'],
    ['monthly_quota', /\b(?:monthly|1[- ]month)\b[^\n.]{0,65}\b(?:quota|allowance|limit)\b[^\n.]{0,55}\b(?:exhausted|exceeded|depleted|used up)\b|月(?:度|套餐)[^。\n]{0,24}(?:额度|配额)[^。\n]{0,24}(?:用尽|耗尽|已满|超出)/i, '当前供应商的月度额度已用尽。'],
    ['quota', /credit balance|insufficient.{0,12}(?:quota|balance)|quota[^\n.]{0,24}(?:exceeded|exhausted|depleted|used up)|out of credits|\b402\b|余额不足|额度不足/i, '额度不足。请检查当前供应商的套餐或余额。'],
    ['auth', /\b401\b|invalid.api.key|authentication failed|unauthenticated|not logged in|not authenticated|please (?:log|sign) in|login required|missing credentials|invalid token|登录过期/i, '鉴权失败。请检查当前连接的登录或凭证。'],
    ['permission', /\b403\b|access.denied|permission_denied|forbidden/i, '当前账号无权使用该服务或模型。'],
    ['rate', /\b429\b|rate.limit|too many requests|限流/i, '当前供应商短期限流，请稍后重试。'],
    ['network', /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ETIMEDOUT|Network Error|Connection error|unable to connect|failed to connect|connection refused|fetch failed|timed?\s*out|超时|代理未启动/i, '路由连接失败。请检查代理、网络和请求地址。'],
    ['upstream', /\b(?:502|503|504)\b|service unavailable|overloaded/i, '当前供应商暂时无法响应。'],
    ['launcher', /spawn.{0,50}\b(?:ENOENT|EACCES|EPERM)\b/i, '无法启动已配置的程序，请检查文件路径和权限。'],
  ]
  const kind = error instanceof ConnectionError ? [error.code, null, raw] : actionable.find(([, test]) => test.test(raw))
  if (!kind) return { code: 'agent', message: raw.slice(0, 1000) || 'Agent 未返回错误详情。' }
  const [code, , message] = kind
  const resetAt = ['monthly_quota', 'quota', 'rate'].includes(code) ? providerResetTime(raw, at) : undefined
  return { code, message: `${connection?.label ? `${connection.label} · ` : ''}${message}`, ...(resetAt && { resetAt }) }
}

export function connectionFailureText({ message, resetAt }) {
  return resetAt ? `${message} 重置时间 ${resetAt.replace('T', ' ').replace(/\.000Z$/, ' UTC')}。` : message
}

// Keep the original file order in the revision. Supplement new checkpoints
// with named, opaque markers, including DSH's separate profile overrides.
const dshFiles = [
  ['config.yaml', 'YAML 主配置'], ['config.toml', 'TOML 主配置'],
  ['.credentials.yaml', '本机登录凭据'], ['profiles/acp/cordis.yml', '后台配置'],
  ['profiles/desktop/cordis.yml', '桌面配置'],
]
const dshOverrides = [
  ['profiles/acp/cordis.patch.yml', '后台补充配置'],
  ['profiles/desktop/cordis.patch.yml', '桌面补充配置'],
]
const dshInputs = [...dshFiles, ...dshOverrides]

function nativeIdentity(agent, cwd) {
  const home = homedir()
  const codexHome = process.env.CODEX_HOME || join(home, '.codex')
  const dshHome = process.env.DSH_HOME || join(home, '.dsh')
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const agyHome = join(home, '.gemini')
  const files = {
    codex: [join(codexHome, 'config.toml'), join(codexHome, 'auth.json'), cwd && join(cwd, '.codex', 'config.toml')].filter((file, index) => index < 2 || file && existsSync(file)),
    claude: [join(claudeHome, 'settings.json'), join(claudeHome, '.credentials.json')],
    dsh: dshFiles.map(([file]) => join(dshHome, file)),
    antigravity: ['settings.json', 'oauth_creds.json', 'google_accounts.json', 'config/settings.json'].map(file => join(agyHome, file)),
  }[agent]?.filter(Boolean) ?? []
  const tracked = files.map(file => configMarker(file, agent === 'codex' ?
    file.endsWith('auth.json') ? codexAuthIdentity : codexRouteSettings : undefined))
  const env = Object.entries(process.env).filter(([key]) => nativeVariables[agent]?.test(key)).sort()
  const model = env.find(([key, value]) => /(?:^|_)MODEL$/i.test(key) && validModel(value))?.[1]
  const customCodex = agent === 'codex' && (env.some(([key]) => /^(?:OPENAI_BASE_URL|OPENAI_API_KEY|CODEX_API_KEY)$/i.test(key)) ||
    files.filter(file => file.endsWith('config.toml')).some(file => {
      try { return /(?:^\s*(?:model|model_provider|base_url|profile)\s*=|^\s*\[(?:model_providers|profiles)\.)/m.test(readFileSync(file, 'utf8')) }
      catch { return existsSync(file) }
    }))
  const secrets = env.filter(([key]) => /api.?key|token|password|secret/i.test(key)).map(([, value]) => value)
  const dshMarkers = agent === 'dsh' ? [
    ...tracked, ...dshOverrides.map(([file]) => configMarker(join(dshHome, file))),
  ].map(digest) : undefined
  return { identity: [tracked, env], model, suggestionsCompatible: !customCodex, secrets, dshMarkers }
}

function bailianProfiles() {
  const file = process.env.WORKBENCH_CC_SWITCH_DB || join(homedir(), '.cc-switch', 'cc-switch.db')
  if (!existsSync(file)) return []
  try {
    const external = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = external.prepare("SELECT id, name, app_type, settings_config FROM providers WHERE app_type IN ('claude', 'claude-desktop') ORDER BY app_type, id").all()
      return rows.flatMap(row => {
        let env
        try { env = JSON.parse(row.settings_config).env } catch { return [] }
        const url = env?.ANTHROPIC_BASE_URL
        if (!idPattern.test(row.id) || typeof url !== 'string' || url.replace(/\/$/, '') !== tokenPlan) return []
        const rawAuth = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY
        const auth = typeof rawAuth === 'string' ? rawAuth.trim() : ''
        const label = typeof row.name === 'string' ? redactConnectionText(row.name, [auth]).trim().slice(0, 90) : ''
        const model = process.env.WORKBENCH_CLAUDE_MODEL || env.ANTHROPIC_MODEL || 'auto'
        return [{ id: `cc-switch:${row.app_type}:${row.id}`, label: `阿里云百炼 Token Plan${label ? ` · ${label}` : ''}`,
          source: `CC Switch · ${row.app_type === 'claude' ? 'Claude Code' : 'Claude Desktop'}`,
          model: validModel(model) ? model : undefined, invalidModel: !validModel(model), auth, env }]
      })
    } finally { external.close() }
  } catch { return [] }
}

// A connectivity probe and an actual job have different meanings. Only compare
// observations of the same configuration. A test failure is not a route failure.
export function connectionTimeline(db,agent,revision,check) {
  const latest = db.prepare(`SELECT r.id,r.created,r.status,c.error_code AS code
    FROM runs r JOIN run_connections c ON c.run=r.id
    WHERE r.agent=? AND c.revision=? AND r.status IN ('done','failed')
    ORDER BY r.id DESC LIMIT 1`).get(agent,revision)
  const verification = check || { status:'unverified' }
  if (!latest || (check && latest.created <= check.checked) || (latest.status !== 'done' && !latest.code))
    return { ...verification, verification, latest }
  return { status:latest.status === 'done' ? 'recent' : 'issue', latest, verification }
}

// Short-lived approvals and session keys must include profile overrides.
// Keep the old aggregate revision intact for already saved relay checkpoints.
export function connectionVersion(connection) {
  const markers = connection.parts?.dshMarkers
  return markers ? digest([connection.revision, markers]) : connection.revision
}

// A new checkpoint requires all its DSH markers as well as the full revision.
// Legacy checkpoints retain their original strict revision comparison.
export function sameRelayRoute(saved, current) {
  if (!saved?.revision || saved.revision !== current.revision) return false
  const markers = saved.parts?.dshMarkers
  if (markers === undefined) return true
  const actual = current.parts?.dshMarkers
  return Array.isArray(markers) && Array.isArray(actual) &&
    markers.length === dshInputs.length && actual.length === markers.length &&
    dshInputs.every((_, index) => Boolean(markers[index]) && markers[index] === actual[index])
}
// Older DSH checkpoints have one aggregate hash. For a v1 document with
// grant records only, an exact historical document may still be a prefix.
// This is diagnostic only. Neither the dispatch pin nor the file is changed.
function appendedDshGrants(saved, current) {
  if (saved.parts || saved.route?.id !== 'native' || current.id !== 'native' ||
      current.pinnedModel || !current.launcher || !/^[a-f0-9]{64}$/.test(saved.revision)) return 0
  const program = [current.launcher, changeMarker(current.launcher.file)]
  const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml')
  let bytes
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size > 65536) return 0
    const [tracked, env] = nativeIdentity('dsh').identity
    const index = tracked.findIndex(([path]) => path === file)
    if (index < 0) return 0
    bytes = readFileSync(file)
    const revision = end => {
      const hash = createHash('sha256').update(bytes.subarray(0, end)).digest('hex')
      return digest(['native', program, [tracked.with(index, [file, hash]), env]])
    }
    if (bytes.length > 65536 || revision(bytes.length) !== current.revision) return 0
    // Accept only the simple, flat form written by the local store. Unknown
    // syntax, duplicate records or additional top-level settings are ambiguous.
    const text = bytes.toString('utf8')
    const header = /^version: 1\r?\nrecords:\r?\n/.exec(text)
    if (!header) return 0
    const record = /  ([\w.-]+\/[\w.-]+):\r?\n    kind: grant\r?\n    payload:\r?\n(?:      [\w-]+: [\w.:/+=-]+\r?\n)+/y
    const keys = new Set(), ends = []
    record.lastIndex = header[0].length
    while (record.lastIndex < text.length) {
      const hit = record.exec(text)
      if (!hit || keys.has(hit[1]) || keys.size >= 32) return 0
      keys.add(hit[1])
      ends.push(record.lastIndex)
    }
    for (let n = ends.length - 2; n >= 0; n--) {
      if (revision(ends[n]) === saved.revision) return ends.length - n - 1
    }
  } catch { /* Retain the generic mismatch if the file cannot be checked. */ }
  finally { bytes?.fill(0) }
  return 0
}

export function routeIssue(agent, label, saved, current) {
  if (current.problem) return { agent, message: label + ' · ' + current.problem.message }
  if (!saved?.revision) return { agent, message: label + ' 缺少原连接记录，不能自动续跑。' }
  if (sameRelayRoute(saved, current)) return null
  const differences = []
  if (saved.route?.id !== current.id) differences.push('路由')
  if (saved.route?.model !== current.model) differences.push('模型')
  for (const [key, name] of Object.entries({ binary:'启动程序', selection:'连接选择', files:'配置或凭据文件', env:'运行环境' })) {
    if (key === 'files' && agent === 'dsh' && saved.parts?.dshMarkers && current.parts?.dshMarkers) {
      const changed = dshInputs.filter((_, i) => saved.parts.dshMarkers[i] !== current.parts.dshMarkers[i])
      if (changed.length) {
        differences.push(...changed.map(([, title]) => title))
        continue
      }
    }
    if (saved.parts?.[key] && current.parts?.[key] && saved.parts[key] !== current.parts[key]) differences.push(name)
  }
  if (agent === 'dsh' && !differences.length) {
    const count = appendedDshGrants(saved, current)
    if (count) return { agent, message: label + ' · 本机登录文件新增了 ' + count +
      ' 条授权记录，追加前的内容与原断点校验一致。仅凭这项变化无法确认账号和模型一致。已保留断点，请勿删除登录信息。' }
  }
  const reason = differences.length ? differences.join('、') + '发生变化' : '连接指纹变化，原记录不足以确定具体差异'
  const missingModel = agent === 'dsh' && !saved.route?.model && !current.model && saved.route?.id === current.id
    ? '路由名称相同，两次记录都没有具体模型，无法据此确认账号和模型一致。' : ''
  return { agent, message: label + ' · ' + reason + '。' + missingModel + '已保留断点，请核对并恢复原配置。' }
}

export function createAgentConnections(db, dataDir, {grokConfig}={}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_routes (agent TEXT PRIMARY KEY, route TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS agent_model_pins (
      agent TEXT NOT NULL, route TEXT NOT NULL, base TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(agent,route)
    );
    CREATE TABLE IF NOT EXISTS project_model_pins (
      project INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent TEXT NOT NULL, route TEXT NOT NULL, base TEXT NOT NULL, model TEXT NOT NULL,
      PRIMARY KEY(project,agent,route)
    );
    CREATE TABLE IF NOT EXISTS scoped_checks (
      agent TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL, code TEXT, message TEXT,
      checked TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(agent,revision)
    );
    CREATE TABLE IF NOT EXISTS agent_connection_checks (
      agent TEXT PRIMARY KEY, revision TEXT NOT NULL, status TEXT NOT NULL, code TEXT, message TEXT, checked TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS run_connections (
      run INTEGER PRIMARY KEY REFERENCES runs(id), route TEXT NOT NULL, revision TEXT NOT NULL, error_code TEXT, tests TEXT
    );
  `)
  if (!db.prepare("SELECT name FROM pragma_table_info('agent_routes') WHERE name = 'generation'").get()) {
    db.exec('ALTER TABLE agent_routes ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
  }
  const read = db.prepare('SELECT route, generation FROM agent_routes WHERE agent = ?')
  const set = db.prepare(`INSERT INTO agent_routes (agent, route, generation) VALUES (?, ?, ?)
    ON CONFLICT(agent) DO UPDATE SET route = excluded.route, generation = agent_routes.generation + 1
    WHERE agent_routes.route != excluded.route`)
  const checkRow = db.prepare('SELECT status, code, message, checked FROM agent_connection_checks WHERE agent = ? AND revision = ?')
  const defaultRoute = agent => ({ id: 'native', label: nativeLabels[agent], source: '本机 CLI 配置' })

  function candidates(agent) {
    return agent === 'claude' ? [...bailianProfiles(), defaultRoute(agent)] : [defaultRoute(agent)]
  }

  function select(agent, route) {
    if (!Object.hasOwn(nativeLabels, agent) || !candidates(agent).some(candidate => candidate.id === route)) throw new ConnectionError('configuration', '找不到选择的连接配置。')
    set.run(agent, route, 1)
  }

  const pinRow=db.prepare('SELECT base,model FROM agent_model_pins WHERE agent=? AND route=?')
  const localPin=db.prepare('SELECT base,model FROM project_model_pins WHERE project=? AND agent=? AND route=?')
  function resolve(agent,cwd,project,base=resolveBase(agent,cwd)) {
    if(!['codex','claude','dsh','antigravity'].includes(agent)) return base
    const global=pinRow.get(agent,base.id)
    const local=project ? localPin.get(project,agent,base.id) : undefined
    const pin=local ?? global
    const version=connectionVersion(base)
    const preference={value:pin?.model||'',version:digest([agent,base.id,version,global,project,local]),
      scope:local?'project':global?'global':'native',global:global?.model||base.model||''}
    if(project) base={...base,projectScope:project}
    if(!pin)return {...base,preference}
    const connection={...base,preference,pinnedModel:pin.model,model:pin.model,
      revision:digest([base.revision,pin.base,pin.model]),suggestionsCompatible:false}
    if(version!==pin.base){
      connection.problem=new ConnectionError('model','指定模型时使用的连接或本机配置已变化。请核对原设置，或在高级设置中重新指定模型。')
    }
    if(agent==='claude' && base.claudeDir){
      connection.env={...base.env,ANTHROPIC_MODEL:pin.model,CLAUDE_CODE_SUBAGENT_MODEL:pin.model}
    }
    return connection
  }

  function setModel({agent,version,model,confirm},cwd,project) {
    if(!['codex','claude','dsh','antigravity'].includes(agent)||confirm!==true)throw Error('请确认当前 Agent 的模型设置。')
    const base=resolveBase(agent,cwd)
    const current=resolve(agent,cwd,project,base)
    if(version!==current.preference.version) throw Error('连接或模型已变化，请重新打开设置。')
    if(model==='') {
      if(project) db.prepare('DELETE FROM project_model_pins WHERE project=? AND agent=? AND route=?').run(project,agent,current.id)
      else db.prepare('DELETE FROM agent_model_pins WHERE agent=? AND route=?').run(agent,current.id)
      return
    }
    if(!validModel(model)||!/^[a-z0-9]/i.test(model)||/^(?:auto$|default$|sk-|ghp_|github_pat_|eyJ|https?:)/i.test(model)) throw Error('请输入明确的模型 ID，或留空使用原配置。')
    if(base.problem) throw base.problem
    if(project) db.prepare('INSERT OR REPLACE INTO project_model_pins VALUES(?,?,?,?,?)').run(project,agent,base.id,connectionVersion(base),model)
    else db.prepare('INSERT OR REPLACE INTO agent_model_pins VALUES(?,?,?,?)').run(agent,base.id,connectionVersion(base),model)
  }

  function resolveBase(agent, cwd) {
    const launcher = agentLauncher(agent)
    const program = [launcher, changeMarker(launcher.file)]
    const saved = read.get(agent)
    const selection = saved?.route || 'native'
    const generation = saved?.generation ? [saved.generation] : []
    const parts = { binary: digest(program), selection: digest([selection, generation]) }
    const native = selection === 'native'
    const routine = agent === 'grokbot' && native && grokConfig?.target
    const route = native ? defaultRoute(agent) : candidates(agent).find(item => item.id === selection)
    const binding = { id: selection, label: route?.label || 'Claude Code · 阿里云百炼', source: route?.source, model: route?.model }
    let problem
    if (selection === 'choose') problem = new ConnectionError('configuration', '检测到多份百炼配置，请在 Agent 配置里选择。')
    else if (!route || (!native && (!route.auth || route.auth === 'PROXY_MANAGED'))) {
      problem = new ConnectionError('configuration', '百炼配置或凭证不可用，请检查 CC Switch 中已选择的配置。')
    } else if (!native && route.invalidModel) {
      problem = new ConnectionError('model', '模型配置格式无效，请检查当前连接的模型名称。')
    } else if (!routine && isAbsolute(launcher.file) && !existsSync(launcher.file)) {
      problem = new ConnectionError('launcher', '已配置的启动程序已移动或删除，请检查 Agent 路径。')
    } else if (agent === 'grokbot' && !routine && !launcherAvailable(agent, launcher)) {
      problem = new ConnectionError('launcher', '未找到 Grok Bot 桌面应用，请在 Agent 设置中重新检测。')
    }
    if (native) {
      const info = nativeIdentity(agent, cwd)
      parts.files = digest(info.identity[0])
      if (info.dshMarkers) parts.dshMarkers = info.dshMarkers
      parts.env = digest(info.identity[1])
      if(agent==='grokbot'&&(grokConfig?.target||grokConfig?.scope)){
        parts.routine=digest(grokConfig)
        generation.push(parts.routine)
        if(routine && (grokConfig.scope===cwd || !launcherAvailable(agent,launcher))) binding.label='Grok Bot 例程 · '+routine.origin
      }
      binding.model = info.model
      return { ...binding, launcher, problem, parts, revision: digest([selection, program, info.identity, ...generation]),
        suggestionsCompatible: info.suggestionsCompatible, secrets: info.secrets }
    }
    const env = Object.fromEntries(Object.keys(process.env).filter(key => claudeVariables.test(key)).map(key => [key, undefined]))
    const revision = digest([selection, program, route?.model, route?.env, ...generation])
    const claudeDir = join(dataDir, 'claude-routes', digest(selection).slice(0, 24))
    return {
      ...binding, launcher, problem, parts: { ...parts, env: digest([route?.env]) }, revision, claudeDir, secrets: [route?.auth],
      env: { ...env, CLAUDE_CONFIG_DIR: claudeDir, ANTHROPIC_BASE_URL: tokenPlan, ANTHROPIC_AUTH_TOKEN: route?.auth,
        ANTHROPIC_MODEL: route?.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: validModel(route?.env.ANTHROPIC_DEFAULT_HAIKU_MODEL) ? route.env.ANTHROPIC_DEFAULT_HAIKU_MODEL : 'qwen3.6-flash',
        ANTHROPIC_DEFAULT_SONNET_MODEL: validModel(route?.env.ANTHROPIC_DEFAULT_SONNET_MODEL) ? route.env.ANTHROPIC_DEFAULT_SONNET_MODEL : 'qwen3.8-flash',
        ANTHROPIC_DEFAULT_OPUS_MODEL: validModel(route?.env.ANTHROPIC_DEFAULT_OPUS_MODEL) ? route.env.ANTHROPIC_DEFAULT_OPUS_MODEL : 'qwen4-max-preview',
        CLAUDE_CODE_SUBAGENT_MODEL: route?.model, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    }
  }

  function ready(agent, snapshot, cwd) {
    if (snapshot.problem) throw snapshot.problem
    if (!sameRelayRoute(snapshot, resolve(agent, cwd, snapshot.projectScope))) throw new ConnectionError('route_changed', '此接力的连接配置已更改，请重新启动接力以使用新配置。')
    if (snapshot.claudeDir) mkdirSync(snapshot.claudeDir, { recursive: true })
  }

  function publicRoute({ id, label, source, model }) { return { id, label, source, model } }

  function timeline(agent, revision) {
    const checked=db.prepare('SELECT status,code,message,checked FROM scoped_checks WHERE agent=? AND revision=?').get(agent,revision)
    return connectionTimeline(db, agent, revision, checked ?? checkRow.get(agent, revision))
  }

  function describe(agent, cwd, project) {
    const current = resolve(agent, cwd, project)
    const tests = db.prepare('SELECT tests FROM run_connections WHERE revision = ? AND tests IS NOT NULL ORDER BY run DESC LIMIT 1')
      .get(current.revision)?.tests
    return {
      launcher: { file: isAbsolute(current.launcher.file) ? current.launcher.file : null,
        available: launcherAvailable(agent, current.launcher) },
      modelPreference:current.preference, route: publicRoute(current), choices: agent === 'claude' ? candidates(agent).map(publicRoute) : [], tests,
      connection: current.problem ? { status: 'failed', ...connectionFailure(current.problem, current) }
        : agent === 'grokbot' && grokConfig?.target ? { status:'routine', origin:grokConfig.target.origin }
        : agent === 'grokbot' ? { status: 'manual', message: '使用桌面应用内当前登录的账号。' }
          : timeline(agent, current.revision) }
  }

  function finishCheck(agent, route, error) {
    const detail = error ? connectionFailure(error, route) : null
    db.prepare('INSERT OR REPLACE INTO scoped_checks(agent,revision,status,code,message) VALUES(?,?,?,?,?)')
      .run(agent,route.revision,error?'failed':'verified',detail?.code??null,detail?connectionFailureText(detail):null)
    if(route.projectScope) return
    db.prepare(`INSERT INTO agent_connection_checks (agent, revision, status, code, message) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(agent) DO UPDATE SET revision = excluded.revision, status = excluded.status,
      code = excluded.code, message = excluded.message, checked = CURRENT_TIMESTAMP`)
      .run(agent, route.revision, error ? 'failed' : 'verified', detail?.code ?? null, detail ? connectionFailureText(detail) : null)
  }

  return { select, setModel, resolve, ready, describe, publicRoute, finishCheck, timeline }
}
