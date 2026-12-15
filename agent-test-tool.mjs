import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { MissingProjectTestEvidence, projectTests, testEvidence, testResult } from './project-tests.mjs'
import { redactConnectionText } from './agent-connections.mjs'

const serverName = 'workbench_tests'
const toolName = 'run_full_test_suite'
export const projectTestToolName = `mcp__${serverName}__${toolName}`

export function runSuite(cwd, signal, progress, suite='auto') {
  const { command, framework } = projectTests(cwd,undefined,suite)
  const npm=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js')
  const [file, args] = command.startsWith('npm') && existsSync(npm)
    ? [process.execPath,[npm,'test']]
    : command === 'npm.cmd test'
    ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', 'npm.cmd test']]
    : command === 'npm test' ? ['npm', ['test']]
      : [process.execPath, command.slice('node '.length).split(' ')]
  progress(command)

  return new Promise((resolve, reject) => {
    // A child suite owns its own TAP stream even when the workbench runs under node --test.
    const env={...process.env,CI:'1'}
    delete env.NODE_TEST_CONTEXT
    const child = spawn(file, args, { cwd, env, signal, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 10 * 60 * 1000 })
    let output = '', startError
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-26000) })
    }
    child.once('error', error => { startError = error })
    child.once('close', code => {
      if (startError || code === null) reject(startError || Error('完整单测已停止或超时。'))
      else resolve({ command, framework, output, result: testResult(output, 'claude', 'completed', code) })
    })
  })
}

export async function createAgentTestTool({ cwd, signal, progress, connection }, label) {
  const authorization = 'Bearer ' + randomUUID()
  const controller = new AbortController()
  const testSignal = AbortSignal.any([signal, controller.signal])
  let pending, proof, failure
  const server = createServer(async (req, res) => {
    if (req.url !== '/tests' || req.headers.authorization !== authorization || req.headers.origin) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    let request
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 16000) {
          res.writeHead(413).end()
          return
        }
      }
      request = JSON.parse(body)
    } catch {
      res.writeHead(400).end()
      return
    }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      res.writeHead(400).end()
      return
    }
    const { id, method, params } = request
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }

    let result, error
    const emptyArguments = params?.arguments === undefined || params.arguments &&
      typeof params.arguments === 'object' && !Array.isArray(params.arguments) && !Object.keys(params.arguments).length
    if (method === 'initialize') {
      result = { protocolVersion: '2025-03-26', serverInfo: { name: serverName, version: '1.0.0' }, capabilities: { tools: {} } }
    } else if (method === 'ping') {
      result = {}
    } else if (method === 'tools/list') {
      result = { tools: [{
        name: toolName, description: 'Run the selected project’s configured full test suite and return the actual exit status and output.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }] }
    } else if (method === 'tools/call' && params?.name === toolName && emptyArguments) {
      try {
        if (!pending) {
          proof = undefined
          failure = undefined
          pending = Promise.resolve().then(() => runSuite(cwd, testSignal, progress)).finally(() => { pending = undefined })
        }
        proof = await pending
        failure = undefined
        const output = redactConnectionText(proof.output, connection?.secrets)
        result = { isError: proof.result.exit !== '0', content: [{
          type: 'text', text: `${proof.command}\n退出码 ${proof.result.exit}\n${output}`,
        }] }
      } catch (cause) {
        proof = undefined
        failure = cause
        result = { isError: true, content: [{ type: 'text', text: redactConnectionText(cause.message, connection?.secrets) }] }
      }
    } else {
      error = { code: -32602, message: 'Unsupported test tool request or arguments.' }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result, error }))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const tool = { type: 'http', url: `http://127.0.0.1:${server.address().port}/tests`, headers: { Authorization: authorization } }
  return {
    config: { mcpServers: { [serverName]: tool } },
    acpServer: { ...tool, name: serverName, headers: [{ name: 'Authorization', value: authorization }] },
    evidence(required) {
      if (failure) throw failure
      if (pending) throw Error(`${label} 的完整测试尚未结束。待办保留为未完成。`)
      if (!proof) {
        if (required) throw new MissingProjectTestEvidence(`${label} 未运行工作台的完整测试。待办保留为未完成。`)
        return {}
      }
      const evidence = testEvidence(label, proof.command, proof.result, proof.framework)
      if (required && !proof.result.counts) throw new MissingProjectTestEvidence(`${label} 的测试命令没有返回可核验的用例统计。`)
      return { testEvidence: evidence, testsVerified: Boolean(proof.result.counts),
        testExecution: { command:proof.command, exitCode:Number(proof.result.exit), log:proof.result.log } }
    },
    close() {
      controller.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
