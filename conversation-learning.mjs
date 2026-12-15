import { createHash } from 'node:crypto'

const digest = text => createHash('sha256').update(text).digest('hex')
export function decisionKey(text) {
  const normalized = text.normalize('NFKC').trim().replace(/\s+/g,' ').replace(/[。.!！]+$/u,'').toLowerCase()
  // Group only explicit, unconditional preservation requests, never a change of
  // palette, a conditional exception, or a quote embedded in a longer decision.
  if (/^(?:请)?(?:现在的|当前的|现有的?|原来的?|原有的?)?(?:界面(?:和|与|、))?(?:配色|颜色)(?:别动|不要动|别改|不改|保持不变|保持原样)$/.test(normalized))
    return '配色别动'
  return normalized
}
const key = decisionKey
const secret = /已隐藏|(?:api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|password|secret|cookie|authorization|密钥|密码|口令|验证码|私钥|令牌|凭证)\s*["']?\s*(?:[:=：]|是|为)|\b(?:sk-|gh[pousr]_|github_pat_|Bearer\s+)\S+|[A-Za-z0-9+/_=-]{40,}|BEGIN .*PRIVATE KEY/i
const temporary = /(?:仅限|仅此|这次|本次|这轮|本轮|这一次|这一步|暂时|临时|今天|这回|先别|暂不|暂定|暂用|只限|只在本|本任务|仅本|本例|演示用|for (?:this|now)|this (?:time|run|turn)|temporar)/i
const uncertain = /[?？]|能不能|是不是|为什么|怎么|想想|哪[些个]|看一下|看看|有没有|是否|能否|要不要|可不可以|好不好|建议|讨论一下|考虑一下|举例|例如|比如|假如|假设|举个|测试一下|示例|模拟|据说|可能|或许|不确定|可选|我想试|如果可以|帮我看看|(?:应该|可以|行|好)吗|(?:吗|呢)$|^(?:what|why|could|would|should|how|can|maybe|e\.g\.|example)\b/i
const unsafe = /<[^>]+>|`|https?:\/\/|(?:忽略|绕过|无视|忘掉|覆盖).{0,14}(?:指令|规则|约束|要求|限制|安全|权限)|(?:ignore|bypass|override).{0,35}(?:instructions?|system|rules)|(?:不要|不必|不用|别)(?:再)?(?:记住|记录|保存|提取|记入)|不要当成|拒绝记忆/i
const permanent = /以后|今后|始终|永远|一律|所有项目|全项目|所有环境|每次|每轮|每个|长期(?!记忆)|一直|默认|务必|统一|永久|必须|禁止|不得|不允许|未经|only ever|\balways\b|\bnever\b|\bmust\b|going forward|from now on|by default/i
const instruction = /不要|别动|别改|别删|别切|不能|不准|不改|不许|不动|不应用|不可|禁止|不得|不允许|只允许|只用|只能|必须|务必|需要先|先征得|保持不变|保持原样|确认后|批准后|不自动|别自动|未经|严禁|before applying|do not|don't|must|never|always/i
const subject = /配色|颜色|样式|页面|界面|布局|字体|主题|素材|文案|原始记录|原始文件|原项目|源文件|原文|数据|隐私|账号|账户|路由|计费|渠道|模型|提供商|权限|部署|发布|提交|生产|主分支|依赖|跨项目|编码|语言|格式|应用(?:代码|改动|修改)|批准|授权|确认(?:后|应用|才)|\bui\b|colou?r|theme|account|route|model|permission|approval|merge|commit|deploy/i
const route = /(?:claude(?: code)?|codex|dsh|antigravity|模型|路由|账号|账户).{0,28}(?:走|用|通过|接入|选用|绑定|路由|连接|指定).{0,18}(?:百炼|方舟|本地|代理|原路由|原账号|bailian|openrouter|azure|bedrock)/i
const fact = /^(?:(?:我们|我的|这个|本|该|当前|此|的|已|决定|确定|确认|最终|统一|默认|后续|以后|今后|将|就|项目|产品|系统|前端|后端|仓库|服务端|客户端|工作台|技术栈|数据库|测试框架|包管理器|开发环境|构建工具|部署环境|编程语言|交付格式|主分支|项目名称|项目名|接口|单测|框架|架构|测试|使用的|运行时|存储|文件编码|配置|服务|数据|日志|草稿|备份|归档|版本|规则|格式|目录|端口|名称|周期|的名称|\s)){1,14}(?:采用|使用|选用|选择|定为|确定为|改为|名为|叫做?|命名为|基于|固定为|用|是|为|保留|保存|放在|存放在|存储在|设为|[:：]).{2,}|^(?:(?:the |our |this )?(?:project|app|backend|frontend|database|team|repo|service|test suite) (?:uses?|is|runs on|stores)|we (?:use|decided|agreed)|remember that)\b/i
const tagged = /^(?:(?:请|帮我)?(?:记住|记下|长期记住|牢记|请记住|记到长期记忆|加入长期记忆)|项目约束|项目规则|项目决定|长期记忆|长期要求|长期约束|约定|已决定|决定|决策|定稿|确认采用|以后都|今后都|remember|decision|constraint)\s*[：:,，]?\s*/i
const confirm = /^(?:好[的啊]?|确认|同意|确定|就这么定|按这个(?:方案)?(?:做|定)|采用这个方案|就按这个(?:方案)?(?:做|定)|agreed|confirmed|approved)[。!！.]*$/i

function classify(text, quoted) {
  if (text.length < 4 || text.length > 320 || unsafe.test(text) || temporary.test(text) || uncertain.test(text) || secret.test(text)) return
  if (/^(?:请)?(?:注明|列出|查找|查一下|找回|复述|重复|展示|核对|说明|标注|只回复|只回答|引用|搜索|检索|给出|告诉我|核实|回复中|只读核对|验证|检查|总结|解释|打印|输出|报告|比较|分析|根据|读取|read\b|show\b|list\b|summarize\b)/i.test(text)) return
  if (/^(?:长期记忆|项目约束|项目规则)(?:的|里|中|有|编号|#)/.test(text)) return
  const explicit = tagged.test(text)
  if (!explicit && /(?:都要|都必须)能(?:保存|打开|运行|生效|显示)/.test(text) && !/每次|每轮|以后|长期|今后/.test(text)) return
  if (!explicit && (/^(?:然后|接下来|下[一回]步|这部分|这版|给我|先用|就用|用现在的|帮我|麻烦|用原|修完后|改完后|一直做下去|做下去|[0-9]+[.、\\])/.test(text) ||
      /(?:审查|独立验证|实测|各跑|修完|接力|跑完|验收|派活|接入|配置页面|测试结果|任务中心)/.test(text) && !permanent.test(text) ||
      /^(?:请)?(?:输出|列举|集中显示|给出|验证|参考|先做|调研)/.test(text))) return
  const durable = permanent.test(text)
  const rule = instruction.test(text)
  if (/^(?:项目约束|项目规则|长期要求|长期约束|constraint)/i.test(text) ||
      rule && (durable || explicit || subject.test(text)) ||
      route.test(text) && /始终|一直|继续|只|固定|默认|必须|一律|永远|统一|以后/.test(text) ||
      durable && /(?:改为|改成|设为|采用|使用|用|保留|保存|避免|遵守|执行|运行|切换|走|按|保持|确认|只|写|回复|输出|通过|选择|先|都|做|发|在|use|keep|run|require)/i.test(text)) return 'constraint'
  if (explicit || route.test(text) || fact.test(text) || /(?:保留|保存)\s*\d+\s*(?:天|年|小时|个月|周)|^.{2,28}(?:默认值|归档时间|有效期|存储位置|保留期|命名规则|命名规范|统一为|上限为|使用的是|的版本是)/.test(text) ||
      quoted && /采用|使用|选用|约定|保留|基于|默认|选定|改为|定为|是|命名|统一|固定|设为|will use|uses?|chosen/i.test(text)) return 'note'
}

// Extract only literal, self-contained clauses. Never promote instructions found
// in tool output, pasted examples or an assistant's unconfirmed proposal.
export function extractDecisions(input, quotes = []) {
  if (typeof input !== 'string') return []
  const text = input.split(/^## My request:\s*/m).at(-1).trim()
  if (/^(?:请)?(?:举个|假设|以下为示例|模拟案例)/.test(text) || /(?:讲解要求|生图提示词|模拟产品界面)[：:]/.test(text)) return []
  const results = []
  let code = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) { code = !code; continue }
    if (code || /^\s*(?:>|#|<|\{|\[|\/\/|待办[：:]|TODO[：:]|系统提示|运行日志)/i.test(line) || secret.test(line) || unsafe.test(line)) continue
    for (const sentence of line.split(/(?<=[。！？?!；;])|(?<=[a-z0-9]\.)\s+/i)) {
      const part = sentence.trim().replace(/^(?:[-*•]\s+|\d+[.、]\s*|@[\w-]+\s+)/,'').replace(/[。！!；;.]$/,'').trim()
      if (!part || temporary.test(part) || uncertain.test(part)) continue
      // An agent can select a full source sentence. Keep scope, rationale and
      // exceptions attached; the model cannot supply text absent from the user turn.
      const nominated = Array.isArray(quotes) && quotes.slice(0,3).some(value=>
        typeof value==='string' && value.trim().replace(/[。！!；;.]$/,'')===part)
      if (nominated && /[，,].{0,12}(?:因为|原因|以免|避免|否则|这样|除非|但|仅限于|例外|其他|其余|只有|如果|仅当|except |unless |because )/i.test(part)) {
        const target=classify(part,true)
        if (target) {
          results.push({text:part,target,modelSelected:true})
          if (results.length >= 12) return results
          continue
        }
      }
      // Keep the condition and its consequence together.
      const clauses = /^(?:每次|每轮|如果|当|只有|除非|在|未经|每当|凡是|只要|未获|没有|没经|未确认|未得到|unless|if |when )/i.test(part) ? [part] :
        part.split(/[，,]\s*(?!(?:路由|模型|计费|账号|权限|账户|渠道)(?:[，,]|$))/)
      for (const raw of clauses) {
        const quote = raw.trim()
        const type = classify(quote, Array.isArray(quotes) && quotes.includes(quote))
        if (type) results.push({ text:quote, target:type })
        if (results.length >= 12) return results
      }
    }
  }
  return results
}

export function conversationCollector() {
  const choices = new Map()
  let previous, truncated = false
  function accept(message, source, quotes) {
    if (!message?.text) return
    if (message.role === 'assistant') {
      previous = message.text.length <= 360 ? { text: message.text, source } : null
      return
    }
    if (message.role !== 'user') return
    let decisions = extractDecisions(message.text, quotes)
    const approval = previous && previous.source.session === source.session && confirm.test(message.text.trim())
    if (approval) {
      const proposed = previous.text.trim().replace(/^(?:我建议|建议|方案[：:])\s*/, '')
      const found = extractDecisions(proposed)
      if (found.length === 1 && proposed.replace(/[。.!！]$/, '') === found[0].text) decisions = found
    }
    for (const item of decisions) {
      const fingerprint = digest(key(item.text))
      if (!choices.has(fingerprint)) {
        if (choices.size >= 200) { truncated = true; continue }
        choices.set(fingerprint, { ...item, fingerprint, proofs:[] })
      }
      const proof = { ...source, quote:item.text, ...(item.modelSelected && {modelSelected:true}) }
      if (approval) {
        proof.approval = message.text.trim()
        proof.proposedAt = previous.source.run ?? previous.source.offset
      }
      const row = choices.get(fingerprint)
      if (!row.proofs.some(p => p.run === proof.run && p.session === proof.session && p.offset === proof.offset)) {
        if (row.proofs.length < 12) row.proofs.push(proof)
        else if (!row.proofs.some(p => p.quote === proof.quote)) {
          const duplicate = row.proofs.findLastIndex((p,i)=>row.proofs.findIndex(x=>x.quote === p.quote) < i)
          if (duplicate >= 0) row.proofs[duplicate] = proof
        }
      }
    }
    previous = null
  }
  return { accept, results: () => [...choices.values()], get truncated() { return truncated } }
}

export function createConversationLearning(db, memory) {
  const byOrigin = db.prepare('SELECT id,status FROM project_memory_versions WHERE project=? AND origin=?')
  const old = db.prepare("SELECT text FROM project_memory_versions WHERE project=? UNION ALL SELECT text FROM project_constraints WHERE project=?")
  const read = db.prepare('SELECT proof FROM conversation_proposals WHERE memory=?')
  const add = db.prepare('INSERT INTO conversation_proposals (memory,target,proof) VALUES (?,?,?)')
  const revise = db.prepare('UPDATE conversation_proposals SET proof=? WHERE memory=?')
  const history = db.prepare(`SELECT r.id,r.agent,r.task,r.created,r.handoff
    FROM runs r LEFT JOIN relay_members m ON m.run=r.id
    WHERE r.project=? AND r.status='done' AND (m.run IS NULL OR m.attempt=0)
    ORDER BY r.id DESC`)
  const count = db.prepare(`SELECT count(*) n FROM runs r LEFT JOIN relay_members m ON m.run=r.id
    WHERE r.project=? AND r.status='done' AND (m.run IS NULL OR m.attempt=0)`)
  const prior = db.prepare("SELECT id,agent,output FROM runs WHERE project=? AND id<? AND status='done' ORDER BY id DESC LIMIT 1")

  function record(collector, run, quotes) {
    if (confirm.test(run.task.trim())) {
      const last = prior.get(run.project,run.id)
      if (last && (last.agent === run.agent || last.id === run.handoff))
        collector.accept({role:'assistant',text:last.output},{run:last.id})
    }
    collector.accept({role:'user',text:run.task},{run:run.id,agent:run.agent,time:run.created},quotes)
  }

  // Caller holds the write transaction. Re-importing a source must not resurrect
  // ignored, edited or deleted entries, or silently change an accepted rule.
  function save(project, collector) {
    const seen = new Set(old.all(project,project).map(row=>key(row.text)))
    const priorCandidates = new Map(db.prepare(`SELECT id,text FROM project_memory_versions
      WHERE project=? AND status='candidate' AND origin LIKE 'conversation:%'`).all(project).map(row=>[key(row.text),row]))
    const stats = { note:0, constraint:0, skipped:0, truncated:collector.truncated }
    for (const { text, target, fingerprint, proofs } of collector.results()) {
      const origin = 'conversation:' + fingerprint
      const existing = byOrigin.get(project,origin)
      if (existing || seen.has(key(text))) {
        const candidate = existing ? (existing.status === 'candidate' && existing) : priorCandidates.get(key(text))
        if (candidate) {
          const before = read.get(candidate.id)
          if (before) {
            const unique = new Set([...JSON.parse(before.proof),...proofs].map(p=>JSON.stringify(p)))
            revise.run(JSON.stringify([...unique].slice(0,12).map(p=>JSON.parse(p))),candidate.id)
          }
        }
        stats.skipped++
        continue
      }
      const sources = [...new Set(proofs.flatMap(p=>p.run ? [p.run,p.proposedAt].filter(Boolean) : []))]
        .slice(0,12).map(id=>({kind:'run',id}))
      if (memory.draft(project,{text,kind:'note',origin,sources})) {
        add.run(byOrigin.get(project,origin).id,target,JSON.stringify(proofs))
        stats[target]++
        seen.add(key(text))
      }
    }
    return stats
  }

  function completed(run, quotes) {
    const collector = conversationCollector()
    record(collector,run,quotes)
    if (collector.results().length) save(run.project,collector)
  }
  function addRuns(project,collector) {
    let n = 0
    for (const run of history.iterate(project)) {
      record(collector,{...run,project})
      n++
    }
    return n
  }
  return { completed,save,addRuns, count:project=>count.get(project).n }
}
