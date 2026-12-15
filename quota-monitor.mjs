import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { bailianEvidence, readCloudQuotaCards } from './cloud-quota.mjs'

const run = promisify(execFile)
const sources = new Map([
  ['openai', { name: 'Codex', missing: '请检查 Codex 的本机登录状态。' }],
  ['modelstudio', { name: '阿里云百炼 Token Plan', missing: '请用百炼官方 CLI（bl）登录对应的百炼控制台账号。' }],
  ['deepseek', { name: 'DeepSeek API', missing: '请为 ai-usagebar 配置 DeepSeek 官方 API 凭证。' }],
  ['antigravity', { name: 'Antigravity', missing: '请检查 Antigravity CLI 的本机登录状态。' }],
])
const localConfig = [
  '[ui]', 'primary = "openai"', 'provider_status = false',
  '[notifications]', 'enabled = false',
  ...['anthropic', 'zai', 'openrouter', 'modelstudio'].flatMap(id => ['[' + id + ']', 'enabled = false']),
  ...['openai', 'deepseek', 'antigravity'].flatMap(id => ['[' + id + ']', 'enabled = true']),
].join('\n') + '\n'

const text = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 240) : ''
function date(value) {
  if (typeof value !== 'string') return
  const time = Date.parse(value)
  if (time > 0) return new Date(time).toISOString()
}

function quotaRow(row) {
  const label = text(row?.label)
  if (!label) return
  if (row.type === 'block' && Array.isArray(row.body)) {
    const details = row.body.map(text).filter(Boolean).slice(0, 40)
    if (details.length) return { label, details }
  }
  if (row.type === 'metric' && Number.isFinite(row.percent) && row.percent >= 0) {
    return { label, usedPercent: row.percent, value: text(row.value), resetAt: date(row.reset_at) }
  }
  if (row.type === 'text') {
    const value = text(row.value)
    return value ? { label, value } : { label, heading: true }
  }
}

function entryMessage(entry, source) {
  if (entry.stale) return '显示上次查询结果'
  if (entry.status === 'ready') return ''
  if (/credential|not.?configur|no .+config|not.?logg|auth|api.?key/i.test(entry.error || '')) {
    return source?.missing || '请检查该数据源在 ai-usagebar 中的登录或凭证配置。'
  }
  return '暂时无法读取额度，请稍后刷新。'
}

export function normalizeQuotaReport(report, configured) {
  if (report?.schema_version !== 1 || !Array.isArray(report.entries)) throw Error('Unsupported usage report')
  const cards = report.entries.flatMap(entry => {
    const id = text(entry?.id)
    if (!id) return []
    const vendor = id.split('@', 1)[0]
    const source = sources.get(vendor)
    const name = text(entry.display_name) || source?.name || id
    const published = Array.isArray(entry.sections) && entry.sections.length ? entry.sections :
      Array.isArray(entry.metrics) ? entry.metrics.map(row => ({ type: 'metric', ...row })) : []
    const rows = published.map(quotaRow).filter(Boolean)
    return [{
      id, vendor, name: vendor === 'modelstudio' ? source.name : name,
      updatedAt: date(entry.fetched_at),
      message: entryMessage(entry, source) || (!rows.length ? '供应商未报告额度。' : ''),
      rows,
    }]
  })
  for (const [vendor, source] of sources) {
    if (cards.some(card => card.vendor === vendor)) continue
    cards.push({ id: vendor, vendor, name: source.name, rows: [],
      message: configured ? '请在 ai-usagebar 中启用此数据源。' : source.missing })
  }
  return cards
}

export function createQuotaMonitor(dataDir, resolveAgent, routeHistory = () => ({})) {
  const bundled = fileURLToPath(new URL('../tools/ai-usagebar.exe', import.meta.url))
  const executable = process.env.WORKBENCH_USAGEBAR || (existsSync(bundled) ? bundled :
    process.platform === 'win32' ? 'ai-usagebar.exe' : 'ai-usagebar')
  async function readUsagebar() {
    const home = process.env.APPDATA
    const config = home && [join(home, 'ai-usagebar', 'config', 'config.toml'), join(home, 'ai-usagebar', 'config.toml')].find(existsSync)
    const defaultPath = join(dataDir, 'quota-monitor-core.toml')
    try {
      if (!config) await writeFile(defaultPath, localConfig, { encoding: 'utf8', flag: 'wx' }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
      const env = { ...process.env }
      const launcher = resolveAgent('antigravity').launcher
      if (launcher?.kind === 'binary' && isAbsolute(launcher.file)) {
        const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH'
        env[pathKey] = [dirname(launcher.file), env[pathKey]].filter(Boolean).join(delimiter)
      }
      const { stdout } = await run(executable, ['--config', config || defaultPath, 'usage', '--json'],
        { cwd: dataDir, windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024, env })
      return { cards: normalizeQuotaReport(JSON.parse(stdout), Boolean(config)) }
    } catch (error) {
      return { error: error.code === 'ENOENT' ? '找不到 ai-usagebar，请安装或配置启动路径。' :
        '读取 ai-usagebar 失败，请稍后刷新并检查本机配置。',
        cards: normalizeQuotaReport({ schema_version: 1, entries: [] }, Boolean(config))
          .map(card => ({ ...card, message: '额度暂不可用。' })) }
    }
  }

  return createQuotaReader(() => resolveAgent('claude'), routeHistory, readUsagebar,
    route => readCloudQuotaCards(dataDir, route))
}

export function createQuotaReader(resolveClaude, routeHistory, readUsagebar, readCloud) {
  let inflight
  const routeKey = route => JSON.stringify([route.revision, route.id, route.label, route.model, route.problem?.code])

  async function read(route, key) {
    const [base, cloud] = await Promise.all([readUsagebar(), readCloud(route)])
    const current = resolveClaude()
    const cards = cloud.map(card => {
      if (card.vendor !== 'modelstudio') return card
      if (routeKey(current) !== key) {
        return { id:card.id, vendor:card.vendor, name:card.name, rows:[],
          message:'读取期间 Claude 连接配置已更改，请刷新额度。' }
      }
      if (!current.id?.startsWith('cc-switch:') || !current.revision) return card
      return { ...card, routeEvidence:bailianEvidence(current, routeHistory(current.revision)) }
    })
    const providers = new Set(cards.map(card => card.vendor))
    return { ...base, cards: [...base.cards.filter(card => !providers.has(card.vendor)), ...cards] }
  }

  // Only coalesce simultaneous requests. A manual refresh after a console
  // login or a credential change must never replay the previous account.
  return () => {
    const route = resolveClaude()
    const key = routeKey(route)
    if (inflight?.key === key) return inflight.promise
    const promise = read(route, key).finally(() => {
      if (inflight?.promise === promise) inflight = undefined
    })
    inflight = { key, promise }
    return promise
  }
}
