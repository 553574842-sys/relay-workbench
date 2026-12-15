import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionTodos } from './session-history.mjs'
import { conversationCollector, extractDecisions } from './conversation-learning.mjs'

const user = text => ({ role:'user', text })
const reply = text => ({ role:'assistant', text })
const titles = rows => sessionTodos(rows).map(x=>x.title)

test('plans, follow-ups and cancellations use explicit user-visible evidence',()=>{
  const tasks = sessionTodos([
    reply('比如下面的场景\n\n- [ ] 演示示例\n- [ ] 验证手机端登录流程'),
    reply('| 优先级 | 功能 | 状态 |\n|--|--|--|\n| P0 | 上下文容量管理 | 待开发 |\n| P1 | 全局个人记忆 | 未实现 |\n| P2 | 代码评审 | 已完成 |'),
    user('回头还要补一份报告。记得清理测试文件。'), user('取消待办：清理测试文件'),
    user('全局个人记忆已经完成了。'),
    reply('> 待办：过时\nTODO: password=unsafe')
  ])
  assert.deepEqual(tasks.map(t=>t.title),['上下文容量管理','补一份报告'])
  assert.ok(tasks.every(t=>t.review))
  assert.match(tasks[0].quote,/P0/)
  assert.deepEqual(titles([user('任务下周发吗？'),reply('我建议先做目录搜索。')]),[])
  assert.deepEqual(titles([user('记得补测试。'),user('补测试不用做了。')]),[])
})
test('a later verification table retires the matching suggestion, not a different agent task',()=>{
  const draft=reply('- [ ] 真实多 Agent 测试失败、自动返工、重新验收。\n- [ ] 真实 Agent 从失败待办继续任务，验证独立工作区保护。\n- [ ] Codex 自动返工')
  const results=reply('| 验收项目 | 结果 |\n|---|---|\n| 四段接力失败自动返工 | ✅ 返工一次后通过 |\n| 并行审查失败后从待办续办 | ✅ 通过 |')
  assert.deepEqual(titles([draft,results]),['Codex 自动返工'])
  assert.deepEqual(titles([user('TODO: 甲任务'),reply('我会继续补测试。')]),['甲任务'])
})
test('temporary and interrogative statements stay out; preserve distinct proof and separate exceptions',()=>{
  for (const t of ['能不能看一下开源的harness agent项目的UI是怎么做的','一直做下去','然后带着不可商用权限','接下来参考 Orca 和 T3 Code 做统一任务中心','默认权限、步骤折叠和自动返工次数都要能保存并实际生效']) assert.deepEqual(extractDecisions(t),[],t)
  const c=conversationCollector()
  const colors=['现在的界面和配色别动','界面和配色别动','配色别动','现有配色别动']
  let offset=0
  for (const text of [...Array(18).fill(colors[0]), ...colors, '以后配色改为绿色']) c.accept(user(text),{session:'a',offset:++offset})
  assert.equal(c.results().length,2)
  assert.deepEqual(new Set(c.results()[0].proofs.map(p=>p.quote)),new Set(colors))
  assert.equal(c.results()[1].text,'以后配色改为绿色')
})
