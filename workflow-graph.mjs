const agents = new Set(['codex', 'claude', 'dsh', 'antigravity', 'grokbot'])
const modes = new Set(['review', 'write'])
const testers = new Set(['dsh', 'antigravity'])
const markers = new Set(['start', 'end'])

function position(point) {
  const { x, y } = point || {}
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 2400 || y < 0 || y > 1460) {
    throw Error('画布节点的位置无效。')
  }
  return { x, y }
}

export function compileCanvas(graph) {
  if (!Array.isArray(graph?.nodes) || graph.nodes.length < 2 || graph.nodes.length > 8) {
    throw Error('画布需要 2 到 8 个 Agent 节点。')
  }

  const nodes = new Map()
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== 'string' || !/^[a-z\d-]{1,48}$/.test(node.id) || markers.has(node.id) ||
        nodes.has(node.id) || !agents.has(node.agent) || !modes.has(node.mode)) throw Error('画布包含无效或重复的节点。')
    if (typeof node.task !== 'string' || !node.task.trim() || node.task.length > 4000) throw Error('请填写每个 Agent 的任务，单个任务最多 4000 字符。')
    const { id, agent, mode, pass, fail } = node
    if (agent === 'grokbot' && mode !== 'review') throw Error('Grok Bot 节点仅支持只读审查和结果导入。')
    if (fail !== null && !testers.has(agent)) throw Error('只有 DSH 和 Antigravity 支持测试失败连线。')
    nodes.set(id, { id, agent, task: node.task.trim(), mode, ...position(node), pass, fail })
  }

  const path = new Set()
  const visited = new Set()
  let ordered = []
  function visit(id) {
    if (path.has(id)) throw Error('画布包含循环连线。')
    if (visited.has(id)) return
    const node = nodes.get(id)
    if (!node) throw Error('请连接开始节点和每个 Agent 的完成出口。')
    path.add(id)
    if (node.fail !== null) visit(node.fail)
    if (node.pass !== 'end') visit(node.pass)
    path.delete(id)
    visited.add(id)
    ordered.push(node)
  }
  if (graph.parallel !== undefined) {
    const writer = nodes.get(graph.entry)
    const [dsh, antigravity] = Array.isArray(graph.parallel) ? graph.parallel.map(id => nodes.get(id)) : []
    if (nodes.size !== 3 || graph.parallel?.length !== 2 || writer?.agent !== 'codex' || writer.mode !== 'write' ||
        writer.pass !== null || writer.fail !== null || dsh?.agent !== 'dsh' || antigravity?.agent !== 'antigravity' ||
        [dsh, antigravity].some(node => node.mode !== 'review' || node.pass !== 'end' || node.fail !== null)) {
      throw Error('并行审查需要 Codex 改代码，连接 DSH 和 Antigravity 两个只读测试节点，再一起进入人工确认。')
    }
    ordered = [writer, dsh, antigravity]
  } else {
    visit(graph.entry)
    if (ordered.length !== nodes.size) throw Error('有 Agent 节点无法从开始到达。')
    ordered.reverse()
  }

  const mentions = ordered.map(node => '@' + node.agent + ' ' + node.task)
  const message = graph.parallel ? mentions[0] + '\n并行审查\n' + mentions.slice(1).join('\n')
    : mentions.join(' → ')
  if (message.length > 8000) throw Error('工作流的任务总长度不能超过 8000 字符。')
  const linear = ordered.every((node, index) => node.pass === (ordered[index + 1]?.id || 'end') &&
    node.fail === null && (index === 0 || node.mode === 'review'))
  const indexes = new Map(ordered.map((node, index) => [node.id, index]))
  const steps = ordered.map(({ agent, task, mode, pass, fail }) => ({
    agent, task, mode, ...(!linear && !graph.parallel && { route: { pass: indexes.get(pass) ?? null, fail: indexes.get(fail) ?? null, mode } }),
  }))
  return {
    canvas: { entry: graph.entry, start: position(graph.start), end: position(graph.end), nodes: [...nodes.values()],
      ...(graph.parallel && { parallel: graph.parallel }) },
    message, mode: ordered[0].mode, steps,
  }
}
