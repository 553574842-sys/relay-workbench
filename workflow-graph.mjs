import {binding,normalizeLogic,usesLogic,checkedValue} from './flow-logic.mjs'
import {localStep} from './suite-node.mjs'
const agents = new Set(['flow','localtest','codex', 'claude', 'dsh', 'antigravity', 'grokbot'])
const modes = new Set(['review', 'write'])
const testers = new Set(['dsh', 'antigravity','localtest'])
const markers = new Set(['start', 'end'])

function position(point) {
  const { x, y } = point || {}
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 2400 || y < 0 || y > 1460) {
    throw Error('画布节点的位置无效。')
  }
  return { x, y }
}

export function compileCanvas(graph) {
  if (!Array.isArray(graph?.nodes) || !graph.nodes.length || graph.nodes.length>32) throw Error('画布需要 1 到 32 个节点。')
  const logic=usesLogic(graph)
  if(graph.nodes.length===1 && !logic && graph.nodes[0]?.agent!=='localtest') throw Error('单个 Agent 可直接在对话中派活。')
  if(graph.parallel && logic) throw Error('固定并行审查不支持变量绑定，请使用并行汇总节点。')
  if(graph.inputs!==undefined && (!graph.inputs || Array.isArray(graph.inputs)||typeof graph.inputs!=='object'))
    throw Error('开始节点需填写 JSON 对象。')
  const aliases=new Set()

  const nodes = new Map()
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== 'string' || !/^[a-z\d-]{1,48}$/.test(node.id) || markers.has(node.id) ||
        nodes.has(node.id) || !agents.has(node.agent) || !modes.has(node.mode)) throw Error('画布包含无效或重复的节点。')
    let bound={}
    if (node.bind) {
      const name=binding(node.bind)
      if(aliases.has(name)) throw Error('重复的输出名称 '+name)
      aliases.add(name)
      bound={bind:name}
    }
    if(node.agent==='flow') {
      if(node.op==='condition' ? !node.fail : node.fail!==null) throw Error('条件判断需要连接是、否两个出口，其他流程节点仅使用完成出口。')
      nodes.set(node.id,{id:node.id,...normalizeLogic(node),...bound,...position(node),pass:node.pass,fail:node.fail})
      continue
    }
    if(node.agent==='localtest') {
      if(node.mode!=='review') throw Error('测试节点不能申请修改权限。')
      nodes.set(node.id,{id:node.id,...localStep(node.suite),...bound,...position(node),pass:node.pass,fail:node.fail})
      continue
    }
    if (typeof node.task !== 'string' || !node.task.trim() || node.task.length > 4000) throw Error('请填写每个 Agent 的任务，单个任务最多 4000 字符。')
    const { id, agent, mode, pass, fail } = node
    if (agent === 'grokbot' && mode !== 'review') throw Error('Grok Bot 节点仅支持只读审查和结果导入。')
    if (fail !== null && !testers.has(agent)) throw Error('只有独立测试、DSH 和 Antigravity 支持测试失败连线。')
    nodes.set(id, { id, agent, task: node.task.trim(), mode, ...bound,...position(node), pass, fail })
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
    if (node.fail !== null && !(node.op==='condition' && node.fail==='end')) visit(node.fail)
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

  const mentions = ordered.map(node => node.agent==='flow'?node.task:'@' + node.agent + ' ' + node.task)
  const message = graph.parallel ? mentions[0] + '\n并行审查\n' + mentions.slice(1).join('\n')
    : mentions.join(' → ')
  if (message.length > (logic?64000:8000)) throw Error('工作流的任务总长度不能超过 8000 字符。')
  const linear = ordered.every((node, index) => node.pass === (ordered[index + 1]?.id || 'end') &&
    node.fail === null && (index === 0 || node.mode === 'review'))
  const indexes = new Map(ordered.map((node, index) => [node.id, index]))
  const steps = ordered.map(({ id,x,y,pass,fail,...step }) => ({
    ...step, ...((logic||!linear) && !graph.parallel && { route: { pass: indexes.get(pass) ?? null, fail: indexes.get(fail) ?? null, mode:step.mode } }),
  }))
  return {
    canvas: { entry: graph.entry, ...(logic && {inputs:checkedValue(graph.inputs??{},16000)}), start: position(graph.start), end: position(graph.end), nodes: [...nodes.values()],
      ...(graph.parallel && { parallel: graph.parallel }) },
    message, mode: ordered[0].mode, steps,
  }
}
