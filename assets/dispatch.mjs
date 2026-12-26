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
export const grokActionError='Grok Bot 无法下载或操作文件。请改为咨询，或手动选择能执行此任务的 Agent。'

// Classify each action locally. A review in a different clause cannot turn a
// file operation into a read-only request. This is a prompt hint, not a sandbox.
function asksForFileAction(task) {
  const action=/下载|上传|执行命令|写入文件|修改文件|删除文件|安装软件|\b(?:download|upload)\b/gi
  for (const clause of task.split(/[，,。！？!?；;\n]|(?:然后|接着|之后|后再|并且|并|再)|\b(?:and|then)\b/i)) {
    for (const match of clause.matchAll(action)) {
      const before=clause.slice(0,match.index).trim()
      const after=clause.slice(match.index+match[0].length).trim()
      if (/(?:禁止|不要|请勿|无需|不用|不允许|不得|不能|别|避免|do not|don't|never)\s*(?:直接|实际|自动)?$/i.test(before)) continue
      if (/(?:如何|怎样|怎么|能否|是否可以|how (?:to|can I|do I))\s*(?:直接|自动|安全地)?$/i.test(before)) continue
      if (/^(?:方案|流程|方式|方法|功能|按钮|页面|链接|逻辑|速度|失败|错误|问题|权限|风险|安全性).*(?:如何|怎么|怎样|是否|建议|分析|评估|[吗呢]$)/.test(after)) continue
      if (/(?:审查|评估|检查|分析|解释|说明|讨论|review|check|explain)\s*[^，。]*$/i.test(before) &&
          !/(?:后|请|帮我|替我|执行|直接|自动|实际|开始|please)\s*$/i.test(before)) continue
      return true
    }
  }
  return false
}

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
  if (agent === 'grokbot' && asksForFileAction(matched[2])) throw Error(grokActionError)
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
