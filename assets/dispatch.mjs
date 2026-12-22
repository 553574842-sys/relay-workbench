const agentName = 'codex|claude(?:[ -]code)?|ds(?:[ -]?harness|h)|deepseek[ -]?harness|antigravity|agy|grok[ -]?bot|midjourney'
export const mention = new RegExp(`^@(${agentName})\\s+([\\s\\S]+)$`, 'i')
const stageMention = new RegExp(`^(?:先\\s*)?(?:让\\s*)?@?(${agentName})(?:\\s+|[：:]\\s*)([\\s\\S]+)$`, 'i')
const nextAgent = `(?:${agentName})(?:\\s|[：:]|$)`
export const handoffSeparator = new RegExp(
  `\\s*(?:[-=]>|→)\\s*(?=@|(?:让\\s*)?${nextAgent})` +
  `|\\s*、\\s*(?=(?:让\\s*)?@?${nextAgent})` +
  `|\\s*(?:[，,；;。]|\\n)+\\s*(?=@${nextAgent}|让\\s*@?${nextAgent})` +
  `|\\s*(?:[，,；;。]|\\s)+\\s*(?=(?:然后|接着|再|最后)\\s*(?:让\\s*)?@?${nextAgent})`,
  'i',
)
function parseStep(message, mode, chain) {
  const text = chain ? message.trim().replace(/^(?:然后|接着|再|最后)\s*/, '') : message
  const matched = (chain ? stageMention : mention).exec(text)
  if (!matched || !matched[2].trim()) throw new Error(chain
    ? '请为每一步指定 Agent 和任务，例如 @Codex 修改代码 → @DSH 审查 → @Antigravity 验证。'
    : '请在开头使用 @Codex、@Claude、@DSH、@Antigravity 或 @GrokBot，并输入任务。')
  const name = matched[1].toLowerCase()
  const agent = name.startsWith('claude') ? 'claude' : name.startsWith('ds') || name.startsWith('deepseek') ? 'dsh'
    : name === 'agy' ? 'antigravity' : name.startsWith('grok') ? 'grokbot' : name
  if (agent === 'grokbot' && mode !== 'review') throw Error('Grok Bot 目前只支持只读审查和结果导入。')
  return { agent, task: matched[2].trim(), mode }
}

export function parseDispatch(data) {
  const message = data.message.trim()
  const parts = message.split(handoffSeparator)
  if (parts.length > 8) throw new Error('一次自动接力最多支持 8 步。')
  const steps = parts.map((part, index) => parseStep(part, index === 0 && data.mode === 'write' ? 'write' : 'review', parts.length > 1))
  if (parts.length>1 && steps.some(step=>step.agent==='midjourney')) throw Error(imageMixError)
  return steps
}

export const imageMixError='Midjourney 需单独发起手动导入。多步任务请在工作流画布使用图片节点。'
export function assertImagePrompt(prompt) {
  if (typeof prompt==='string' && handoffSeparator.test(prompt)) throw Error(imageMixError)
}
