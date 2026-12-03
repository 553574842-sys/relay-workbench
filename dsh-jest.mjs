import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { projectTests, testResult } from './project-tests.mjs'

const script = fileURLToPath(import.meta.url)
const toolName = 'run_jest_suite'
const aclModule = 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-sandbox-windows-acl/lib/index.js'
const jestArgs = ['./node_modules/jest/bin/jest.js', '--runInBand', '--no-cache']
const commands = {
  npm: 'npm.cmd test',
  'npm-serial': 'npm.cmd test -- --runInBand',
  jest: `node ${jestArgs.join(' ')}`,
}

export function jestToolServer(cwd, executable) {
  return { name: 'workbench_jest', command: process.execPath, args: [script, cwd, executable], env: [] }
}

export function isJestTool(title) {
  return typeof title === 'string' && /(?:^|[_/.-])run_jest_suite$/.test(title)
}

export function jestToolResult(text) {
  const result = /^\[workbench-jest (npm|npm-serial|jest) (-?\d+)\]\r?\n([\s\S]*)$/m.exec(text)
  if (!result) return
  const [, mode, exit, output] = result
  return { command: commands[mode], result: testResult(output, 'jest', 'completed', Number(exit)) }
}

async function sandboxRun(cwd, temp, mode, node, executable) {
  const library = pathToFileURL(join(dirname(executable), aclModule)).href
  const { AclSandbox, tempWriteSid, workspaceWriteSid } = await import(library)
  // This vendor mode can grant a private temporary directory without granting any workspace roots.
  const sandbox = new AclSandbox({
    mode: 'workspace-write', writableDirs: [], tempDir: temp,
    writeSid: workspaceWriteSid(temp), tempWriteSid: tempWriteSid(temp),
  })
  try {
    await sandbox.init()
    process.env.TMP = temp
    process.env.TEMP = temp
    process.env.CI = '1'
    delete process.env.ELECTRON_RUN_AS_NODE
    const npm = mode !== 'jest'
    const command = npm ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : node
    const args = npm ? ['/d', '/s', '/c', commands[mode]] : jestArgs
    const child = sandbox.spawn({ command, args, cwd, stdio: 'inherit' })
    return (await child.wait()).exitCode
  } finally {
    sandbox.dispose()
  }
}

async function runJest(cwd, executable, signal) {
  const plan = projectTests(cwd, 'dsh')
  if (plan.framework !== 'jest') throw new Error('当前项目的测试命令已变更，请重新启动审查。')
  const root = realpathSync(tmpdir())
  const relativeTemp = relative(cwd, root)
  if (!relativeTemp || (!isAbsolute(relativeTemp) && relativeTemp !== '..' && !relativeTemp.startsWith('..\\'))) {
    throw new Error('Jest 的私有临时目录必须位于项目目录之外。')
  }
  const temp = mkdtempSync(join(root, 'workbench-jest-'))
  try {
    function execute(mode) {
      return new Promise((resolve, reject) => {
        const child = spawn(executable, ['--expose-internals', script, '--sandbox', cwd, temp, mode, process.execPath, executable], {
          cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'], signal, timeout: 15 * 60 * 1000,
        })
        let output = ''
        for (const stream of [child.stdout, child.stderr]) {
          stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-26000) })
        }
        // Wait for close before removing the temporary directory, including on cancellation.
        let error
        child.once('error', cause => { error = cause })
        child.once('close', code => {
          if (error || code === null) reject(error || new Error('Jest 测试进程超时或被停止。'))
          else resolve({ mode, code, output })
        })
      })
    }
    const npm = plan.command === commands.npm
    let result = await execute(npm ? 'npm' : 'jest')
    const parsed = testResult(result.output, 'jest', 'completed', result.code)
    if (npm && plan.fallback && parsed.processBlocked && !parsed.counts) result = await execute('npm-serial')
    return result
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

function serveJest(cwd, executable) {
  const controller = new AbortController()
  const input = createInterface({ input: process.stdin })
  let run
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  input.once('close', () => controller.abort())
  input.on('line', async line => {
    let request
    try { request = JSON.parse(line) } catch { return }
    if (request?.id === undefined) return
    const { method, id, params } = request
    let result
    if (method === 'initialize') {
      result = { protocolVersion: '2025-06-18', serverInfo: { name: 'workbench_jest', version: '1.0.0' }, capabilities: { tools: {} } }
    } else if (method === 'ping') {
      result = {}
    } else if (method === 'tools/list') {
      result = { tools: [{
        name: toolName, description: 'Run the current project’s full Jest suite in a Windows sandbox that grants writes only to its private temporary directory.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }] }
    } else if (method === 'tools/call' && params?.name === toolName && Object.keys(params.arguments ?? {}).length === 0) {
      try {
        const { mode, code, output } = await (run ??= runJest(cwd, executable, controller.signal))
        result = { content: [{ type: 'text', text: `[workbench-jest ${mode} ${code}]\n${output}` }] }
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: error.message }] }
      }
    } else {
      return send({ id, error: { code: -32601, message: 'Unsupported Jest tool request' } })
    }
    send({ id, result })
  })
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  if (process.argv[2] === '--sandbox') {
    process.exitCode = await sandboxRun(...process.argv.slice(3))
  } else serveJest(process.argv[2], process.argv[3])
}
