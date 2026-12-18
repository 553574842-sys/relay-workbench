import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'

const nativeSuite = 'node --permission --allow-fs-read=. --test --test-isolation=none --test-reporter=tap'
const dshNativeSuite = 'node --test --test-isolation=none --test-reporter=tap'
const vitestSuite = 'node ./node_modules/vitest/vitest.mjs run --pool=threads --maxWorkers=1'
const jestSuite = 'node ./node_modules/jest/bin/jest.js --runInBand --no-cache'
const frameworkCommands = { vitest: vitestSuite, jest: jestSuite }
const runFile = promisify(execFile)

// Scope the opt-out to this step. A separate test node and parallel checks
// still require complete evidence regardless of the writer's instructions.
export function skipsStepTests(task) {
  return /(?:不要|不用|无需|禁止|别|不)\s*(?:再\s*)?(?:(?:自己|亲自|自行)\s*)?(?:运行|执行|跑|调用)[^，。；\n]{0,15}(?:单测|测试|工具|终端|命令)|\b(?:do not|don't|skip)\s+(?:run(?:ning)?\s+)?(?:the\s+)?(?:tests?|tools?|terminal)\b/i.test(task)
}

export async function prepareIsolatedNpmTests(cwd, signal, progress) {
  if (!existsSync(join(cwd, 'package-lock.json')) || existsSync(join(cwd, 'node_modules'))) return
  if (spawnSync('git', ['check-ignore', '-q', '--', 'node_modules/'], { cwd, windowsHide: true, timeout: 3000 }).status !== 0) {
    // Installing dependencies must not add them to the Git snapshot or change the original repository's ignore rules.
    return
  }
  progress('在独立目录准备 npm 测试依赖…')
  const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const args = ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund']
  try {
    if (existsSync(npmCli)) await runFile(process.execPath, [npmCli, ...args], { cwd, signal, timeout: 120000, windowsHide: true })
    else await runFile('npm', args, { cwd, signal, timeout: 120000, windowsHide: true })
  } catch (error) {
    throw Error('独立工作区无法从本地 npm 缓存准备测试依赖。' + String(error.stderr || error.message).trim().slice(0, 1500))
  }
}

export function projectTests(cwd, agent, suite='auto') {
  if(suite==='node') return {command:nativeSuite,framework:'node'}
  if(Object.hasOwn(frameworkCommands,suite)) return {command:frameworkCommands[suite],framework:suite}
  if(suite!=='auto') throw Error('不支持这个测试入口。')
  const path = join(cwd, 'package.json')
  let pkg = {}
  if (existsSync(path)) {
    try { pkg = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) } catch (error) {
      throw new Error(`无法读取项目的 package.json：${error.message}`)
    }
  }
  const scripts = pkg?.scripts || {}
  const test = typeof scripts.test === 'string' ? scripts.test.trim() : ''
  const framework = /^(vitest|jest)(?:\s|$)/.exec(test)?.[1] || (/^node\s+--test(?:\s|$)/.test(test) ? 'node' : undefined)
  const nodeCommand = agent === 'dsh' ? dshNativeSuite : nativeSuite
  if (test && !/^echo ["']?Error: no test specified\b/i.test(test)) {
    const command = process.platform === 'win32' ? 'npm.cmd test' : 'npm test'
    // Simple scripts can use the same framework directly if the sandbox cannot start npm's child.
    let fallback
    if (!scripts.pretest && !scripts.posttest) {
      if (/^vitest(?:\s+run)?$/.test(test)) fallback = vitestSuite
      else if (/^jest(?:\s+--(?:runInBand|no-cache))*$/.test(test)) fallback = jestSuite
      else if (test === 'node --test') fallback = nodeCommand
    }
    return { command, framework, fallback }
  }
  const installed = name => existsSync(join(cwd, 'node_modules', name, 'package.json'))
  const configured = name => ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].some(ext => existsSync(join(cwd, `${name}.config.${ext}`)))
  const declared = name => configured(name)
    || [pkg?.devDependencies, pkg?.dependencies, pkg?.optionalDependencies].some(deps => Object.hasOwn(deps || {}, name))
  for (const name of ['vitest', 'jest'].sort((a, b) => Number(configured(b)) - Number(configured(a)))) {
    if (declared(name) || installed(name)) return { command: frameworkCommands[name], framework: name }
  }
  return { command: nodeCommand, framework: 'node' }
}

export function testResult(raw, shell, status, exitCode) {
  const text = stripVTControlCharacters(raw).replaceAll('\r', '')
  const exit = shell === 'dsh'
    ? (/^\[exit code: (-?\d+)\]$/mi.exec(text)?.[1]
      ?? (status === 'completed' && !/^\[(?:timed out|stopped|killed by signal)/m.test(text) ? '0' : undefined))
    : Number.isInteger(exitCode) ? String(exitCode) : /^Command exited with code (-?\d+)\.$/m.exec(text)?.[1]
  const counts = lastCounts(text)
  const spawnBlocked = /\b(?:spawn(?:[ \t]+[^\r\n]+)?[ \t]+EPERM|cannot spawn)\b/i.test(text)
  const cacheBlocked = shell === 'dsh' && /\[sandbox: file access denied under read-only mode\]/i.test(text)
    && /\bEPERM: operation not permitted, (?:mkdir|open)\b[^\r\n]*(?:[/\\]jest[/\\']|[/\\]haste-map-)/i.test(text)
  const result = {
    exit, counts, log: text.length > 16000 ? `${text.slice(0, 6000)}\n[…日志已截取…]\n${text.slice(-10000)}` : text.trim(),
    cacheBlocked: exit !== '0' && !counts && cacheBlocked,
    processBlocked: exit !== '0' && (spawnBlocked && (!counts || /^\s*(?:#\s+)?(?:error|Error):\s+spawn\b/m.test(text))
      || !counts && /\b(?:permission denied|access is denied|ERR_ACCESS_DENIED)\b/i.test(text)),
  }
  if (exit !== undefined && exit !== '0' && !result.cacheBlocked && !result.processBlocked) {
    const failedCases = [...new Set(Array.from(text.matchAll(
      /^[ \t]*●[ \t]+([^\n]+)|^[ \t]*FAIL[ \t]+([^\n]+)|^not ok \d+ - ([^\n]+)/gm,
    ), match => (match[1] || match[2] || match[3]).trim().slice(0, 360)))].slice(0, 30)
    if (counts?.[2] > 0 || failedCases.length > 0) {
      result.failure = {
        exitCode: Number(exit),
        failedCases,
        log: result.log,
      }
    }
  }
  return result
}

function lastCounts(text) {
  const tap = [...text.matchAll(/^(?:#|ℹ) tests (\d+)\n(?:#|ℹ) suites \d+\n(?:#|ℹ) pass (\d+)\n(?:#|ℹ) fail (\d+)\n(?:#|ℹ) cancelled (\d+)\n(?:#|ℹ) skipped (\d+)\n(?:#|ℹ) todo (\d+)/gm)].at(-1)
  if (tap) return tap.slice(1).map(Number)
  const jest = [...text.matchAll(/^\s*Tests:[ \t]+([^\n]+)$/gm)].at(-1)
  const vitest = [...text.matchAll(/^\s*Tests[ \t]+([^\n]+)$/gm)].at(-1)
  const summary = (jest || vitest)?.[1]
  if (!summary) return null
  const count = label => Number(new RegExp(`\\b(\\d+)\\s+${label}\\b`).exec(summary)?.[1] ?? 0)
  const total = jest ? count('total') : Number(/\((\d+)\)\s*$/.exec(summary)?.[1] ?? 0)
  return [total, count('passed'), count('failed'), count('cancelled'), count('skipped'), count('todo')]
}

export class ProjectTestFailure extends Error {
  constructor(message, details) {
    super(message)
    this.details = details
  }
}

export class MissingProjectTestEvidence extends Error {}

// Only accept the project's complete command. A matching phrase in shell output
// or a filtered command (such as npm test -- file.test.js) is insufficient.
export function codexSuiteProof(cwd, item, started) {
  if (!Number.isInteger(item.exitCode) || (item.cwd ?? started?.cwd ?? cwd) !== cwd) return
  const raw = String(item.command ?? started?.command ?? '').trim()
  const wrapped = /^(?:"[^"]*\\(?:pwsh|powershell)\.exe"|(?:pwsh|powershell)(?:\.exe)?)\s+(?:-NoProfile\s+)?-Command\s+(["'])([^"'\r\n]+)\1$/i.exec(raw)
  const command = wrapped?.[2] ?? raw
  const plan = projectTests(cwd, 'codex')
  const full = new Set([plan.command,plan.fallback].filter(Boolean))
  if (plan.command === 'npm.cmd test') full.add('npm test')
  if (plan.command === nativeSuite) full.add('node --test')
  if (!full.has(command)) return
  const result = testResult(String(item.aggregatedOutput ?? ''), 'codex', item.status, item.exitCode)
  const evidence = testEvidence('Codex', command, result, plan.framework)
  return { testEvidence: evidence, testsVerified: Boolean(result.counts),
    testExecution: {command, exitCode:item.exitCode, log:result.log} }
}

export function recordedTest(report, tests, failure) {
  const execution = failure || report?.testExecution
  if (execution) {
    const { command, exitCode, log } = execution
    return { command, exitCode, log, source: 'output' }
  }
  const log = report?.verification
  const archived = log && /^(?:实际单测执行|实际测试命令)：([^\n]+)\n退出码 (-?\d+)/.exec(log)
  return tests && archived ? { command: archived[1], exitCode: Number(archived[2]), log, source: 'summary' } : null
}

export function testEvidence(label, command, result, framework) {
  if (!result || result.exit === undefined) throw new MissingProjectTestEvidence(`${label} 未返回测试命令的最终退出状态。`)
  if (result.exit !== '0') {
    const message = `${label} 测试命令 ${command} 失败，退出码 ${result.exit}。`
    if (result.failure) throw new ProjectTestFailure(message, { command, ...result.failure })
    throw new Error(message)
  }
  if (!result.counts) {
    if (framework) throw new MissingProjectTestEvidence(`${label} 的测试命令已退出，但没有返回可核验的测试统计。`)
    return `实际测试命令：${command}\n退出码 0 · 测试数量未核验`
  }
  const [total, passed, failed, cancelled, skipped, todo] = result.counts
  if (!total || passed !== total || failed || cancelled || skipped || todo) {
    throw new Error(`${label} 未通过完整单测：${total} 项测试，${passed} 通过，${failed} 失败，${cancelled} 取消，${skipped} 跳过，${todo} 待办。`)
  }
  return `实际单测执行：${command}\n退出码 0 · ${total} 项测试 · ${passed} 通过 · 0 失败 · 0 跳过`
}
