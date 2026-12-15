// Parse public dialogue only. Implicit requests and plans are suggestions,
// never authority to execute work or change an existing project todo.
const clean = s => s.replace(/\*\*|__|~~/g,'').replace(/^\s*[•*-]\s*/,'').trim()
const titleColumn = /^(?:任务|待办|事项|问题|功能|升级内容|升级项|需求|工作项|验收项目|功能项|task|feature|item)$/i
const statusColumn = /^(?:状态|当前状态|进展|完成情况|结果|status|state)$/i
const pending = /未完成|未开发|未实现|未接入|未解决|未开始|待[做办开验补确处修清]|等待(?:你|人工)?确认|需要优化|还没|部分|仍需|进行中|下一步|缺少|尚未|🔴|🟡|pending|in progress|not (?:done|started)/i
const finished = /已(?:完成|取消|验收|解决|修复|交付|上线|关闭|移除)|通过|✅|done|completed|cancelled/i
const example = /(?:比如|举例|举个|以下是示例|例如|示例[：:]|假设|模拟案例|仅供演示|for example|e\.g\.|example:)/i
const secret = /已隐藏|(?:password|api[ _-]?key|secret|token|密钥|令牌|密码|凭证)[\s"']*(?:[:=：]|是)|(?:sk-|gh[pousr]_|github_pat_|Bearer\s+)\S{6,}/i
const cells = line => line.replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(x=>clean(x.replace(/\\\|/g,'|')))
export function parseTasks(row, emit) {
  const user = row.role === 'user'
  let code = false, sample = false, columns
  for (const part of (row.text || '').split(/\r?\n/)) {
    const raw = part.trim()
    if (/^(?:\x60{3}|~~~)/.test(raw)) { code = !code; continue }
    if (code || !raw || /^(?:>|<)/.test(raw) || secret.test(raw)) continue
    const line = clean(raw)
    const put = (value, done, kind, review=false) => {
      const title = clean(value)
      if (title && !secret.test(title)) emit(title,done,kind,{review,quote:raw.slice(0,360)})
    }
    if (/^#|^(?:实际|正式|真实|真正|本项目)(?:待办|任务|需求)/.test(line)) sample = false
    if (example.test(line) && !raw.startsWith('|')) { sample = true; continue }
    if (sample) continue
    if (raw.startsWith('|')) {
      const fields = cells(raw)
      const title = fields.findIndex(v=>titleColumn.test(v))
      if (title >= 0) {
        const status = fields.findIndex(v=>statusColumn.test(v))
        columns = status >= 0 || fields.includes('优先级') ? {title,status} : null
        continue
      }
      if (!columns || !fields[columns.title] || /^:?-+:?$/.test(fields[columns.title])) continue
      const state = fields[columns.status] ?? ''
      if (pending.test(state) || (columns.status < 0 && fields.some(v=>/^P[0-3]$/i.test(v))))
        put(fields[columns.title],false,'计划表',true)
      else if (finished.test(state)) put(fields[columns.title],true,'结果表')
      continue
    }
    columns = null
    const check = /^(?:[-*+]\s*)?(?:\[([ xX✓])\]|(待办|未完成|下一步|TODO|已完成|DONE|已取消|取消待办)\s*[：:])\s*(.+)$/i.exec(raw)
    if (check) {
      put(check[3],/^(?:x|✓|已完成|DONE|已取消|取消待办)$/i.test(check[1] || check[2]),user?'用户消息':'回复',!user)
      continue
    }
    if (row.commentary || /[?？]|什么|如何|为什么|几件事|当时还|曾经|现在已经/.test(line)) continue
    for (const text of line.split(/[。；！\n]/).map(s=>s.trim())) {
      if (!text || /[?？]|是否|要不要|能不能|如果|可以考虑|我建议|建议先|还没完成吗/.test(text)) continue
      const closed = text.match(/^(?:取消待办|不再需要|不用再做|不做了[，,]|已经完成了?|已完成|已取消|已修复|已交付|已实现|取消了?)\s*[：:]?\s*(.+)$/)
        || text.match(/^(.{2,100}?)(?:已经|现已|已)(?:完成|做好|通过验收|修复|上线|取消|解决)了?$/)
        || text.match(/^(.{2,100}?)(?:先不做了|不用做了|取消掉|不再做了)$/)
      if (closed) { put(closed[1],true,'后续更正'); continue }
      if (!user && !/^(?:后续需要|后续还要|待补|下次需要|我还会)/.test(text)) continue
      const open = text.match(/^(?:请)?(?:回头(?:记得|还要|再)?|记得|别忘了?|接下来还要|之后还要|之后再|后面再|以后再|还得|还需要|列入待办[，,]?|帮我记一下[，,]?|记到待办里[，,]?|我还会|我会继续|后续需要|还有一项[，,]?)\s*(.{2,160})$/)
        || text.match(/^(.{2,90}?)(?:还没做|还没完成|还没有实现|仍待开发|后面再接|后面再做)$/)
      if (open && !/[：:]$/.test(open[1])) put(open[1],false,user?'口头约定':'回复承诺',true)
    }
  }
}

// Compare completion reports with earlier checklist wording only when a
// specific action and subject survive the rewrite. Never update stored tasks.
export function completionMatches(title, evidence) {
  const subject = text => text.normalize('NFKC').toLowerCase()
    .replace(/^(?:真实|多\s*agent|agent\b|并行审查|四段接力|\s)+/g,'')
    .replace(/[,，、](?:重新验收|验证.+|复测)[。.]?$/,'')
    .replace(/[\s，、。,.·]/g,'')
    .replace(/(?:测试)?失败后?(?=自动)|失败后从待办|从失败待办/g,m=>m.includes('待办')?'失败待办':'')
    .replace(/续办|继续任务|继续修复/g,'继续任务')
  const a = subject(title), b = subject(evidence)
  if (a.length < 4 || a !== b) return false
  return (title.match(/#\d+|codex|dsh|claude|antigravity/gi)||[]).join().toLowerCase() ===
    (evidence.match(/#\d+|codex|dsh|claude|antigravity/gi)||[]).join().toLowerCase()
}
