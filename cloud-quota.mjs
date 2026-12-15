import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const bailianId = 'modelstudio'
const arkId = 'volcengine'
const products = {
  'agent-plan': 'Agent Plan 个人版',
  'coding-plan': 'Coding Plan 个人版',
  'agent-plan-team': 'Agent Plan 企业版',
  'coding-plan-team': 'Coding Plan 企业版',
  'agent-plan-team-shared-pool': 'Agent Plan 企业共享包',
}
const periods = { '5h': '5 小时额度', session: '短期额度', weekly: '周额度', monthly: '月度额度' }
const units = { Hour: '小时', Day: '天', Week: '周', Month: '个月' }
const priority = { Hour: 1, Day: 24, Week: 168, Month: 720 }
const count = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
function number(value) {
  const candidate = typeof value === 'string' && value.trim() ? Number(value) : value
  if (Number.isFinite(candidate) && candidate >= 0) return candidate
}
function reset(value) {
  const numeric = number(value)
  const time = numeric !== undefined ? (numeric < 100000000000 ? numeric * 1000 : numeric) :
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN
  if (time > 0 && time < 8640000000000000) return new Date(time).toISOString()
}
const rate = (label, usedPercent, resetAt, value = '') => ({ label, usedPercent, resetAt, value })

export function bailianQuotaRows(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('Invalid Bailian report')
  return Object.entries(result).flatMap(([field, used]) => {
    const match = /^(per(\d+)(Hour|Day|Week|Month))Percentage$/.exec(field)
    // The official CLI preserves the raw usage ratio in its JSON output.
    const ratio = number(used)
    if (!match || ratio === undefined) return []
    const [, key, amount, unit] = match
    const label = key === 'per1Month' ? '月度额度' : key === 'per1Week' ? '周额度' : amount + ' ' + units[unit] + '额度'
    return [{ order: Number(amount) * priority[unit], row: rate(label, ratio * 100, reset(result[key + 'ResetTime'])) }]
  }).sort((a, b) => a.order - b.order).map(({ row }) => row)
}

export function arkQuotaRows(result) {
  if (!Array.isArray(result?.items)) throw Error('Invalid Ark report')
  const rows = []
  for (const item of result.items) {
    if (!item || !Object.hasOwn(products, item.product)) continue
    const label = products[item.product]
    if (item.error) {
      const message = /access.?denied|forbidden|no seat/i.test(item.error) ? '当前登录身份无法查询此套餐。' : '此套餐暂时无法读取。'
      rows.push({ label, value: message })
      continue
    }
    if (!item.subscribed || !Array.isArray(item.periods)) continue
    rows.push({ label, heading: true })
    for (const period of item.periods) {
      if (!period || !Object.hasOwn(periods, period.label)) continue
      const used = number(period.used), total = number(period.total)
      const percent = number(period.percent) ?? (used !== undefined && total > 0 ? used / total * 100 : undefined)
      const value = used !== undefined && total > 0 ? '余 ' + count.format(Math.max(0, total - used)) + ' / ' + count.format(total) : ''
      if (percent !== undefined) rows.push(rate(periods[period.label], percent, reset(period.reset_at), value))
    }
    if (rows.at(-1)?.heading) rows.push({ label: '额度', value: '供应商未报告额度。' })
  }
  return rows
}

function commandFor(modules, vendor) {
  const defaultName = vendor === bailianId ? 'bl' : 'arkcli'
  const configured = vendor === bailianId ? process.env.WORKBENCH_BAILIAN_CLI : process.env.WORKBENCH_ARKCLI
  const local = vendor === bailianId ? join(modules, 'bailian-cli', 'dist', 'bailian.mjs') :
    join(modules, '@volcengine', 'ark-cli-win32-x64', 'bin', 'arkcli-windows-amd64.exe')
  const entry = configured || (existsSync(local) ? local : defaultName + (process.platform === 'win32' ? '.exe' : ''))
  return ['.mjs', '.js', '.cjs'].includes(extname(entry).toLowerCase()) ? [process.execPath, entry] : [entry]
}

async function query(dataDir, vendor, args, makeRows, login) {
  const [command, ...prefix] = commandFor(join(dataDir, 'quota-clis', 'node_modules'), vendor)
  const isBailian = vendor === bailianId
  const commandArgs = isBailian ? [...prefix, ...args, '--timeout', '8'] : [...prefix, ...args]
  const options = { cwd: dataDir, windowsHide: true, timeout: isBailian ? 10000 : 24000, maxBuffer: 1024 * 1024 }
  let retry = isBailian
  while (true) {
    try {
      const { stdout } = await execute(command, commandArgs, options)
      const payload = JSON.parse(stdout.trim())
      const rows = makeRows(payload)
      const account = payload?.accountId ?? payload?.account_id ?? payload?.uid
      const masked = /^[0-9]{7,32}$/.test(String(account)) ? ' · 尾号 ' + String(account).slice(-4) : ' · 未返回账号标识'
      return { rows, identity: (isBailian ? '百炼 CLI 当前登录身份' : '火山方舟 CLI 当前登录身份') + masked, updatedAt: new Date().toISOString(), message: rows.length ? '' : '当前账号未返回可显示的套餐额度。' }
    } catch (error) {
      const detail = String(error.stderr || '') + '\n' + String(error.stdout || '')
      const forbidden = /access.?denied|forbidden|not.?authori[sz]ed/i.test(detail)
      const needsLogin = (isBailian && error.code === 3) ||
        /log.?in|not.?authenticated|credentials?|未登录|授权|console.{0,20}token|invalid.{0,10}token/i.test(detail)
      // Bailian CLI exit codes 5 and 6 indicate request timeouts and network errors.
      if (retry && !forbidden && !needsLogin && (error.code === 5 || error.code === 6 ||
          (error.killed && error.signal === 'SIGTERM') || /\bHTTP(?: status)?\s+50[0234]\b/i.test(detail))) {
        retry = false
        continue
      }
      const message = error.code === 'ENOENT' ? '缺少供应商官方 CLI。' :
        forbidden ? '当前登录身份没有查询套餐额度的权限。' :
        needsLogin ? login : '暂时无法读取套餐额度，请稍后刷新。'
      return { rows: [], message }
    }
  }
}

export function quotaRouteInfo(route) {
  if (!route?.id?.startsWith('cc-switch:')) return '当前 Claude 路由未关联此套餐。'
  return ['Claude Code 路由', route.label, route.model, '账号关联未核实，套餐余量不能证明路由可用。'].filter(Boolean).join(' · ')
}

export async function readCloudQuotaCards(dataDir, route) {
  const [ba, ark] = await Promise.all([
    query(dataDir, bailianId, ['usage', 'token-plan', '--output', 'json', '--quiet'], bailianQuotaRows, '请登录当前 Token Plan 所属的百炼控制台账号。'),
    query(dataDir, arkId, ['usage', 'plan', '--format', 'json'], arkQuotaRows, '请在火山方舟官方 CLI 登录要监控的套餐账号。'),
  ])
  return [
    { id: bailianId, vendor: bailianId, name: '阿里云百炼 Token Plan', routeInfo: quotaRouteInfo(route), ...ba },
    { id: arkId, vendor: arkId, name: '火山方舟', ...ark },
  ]
}
