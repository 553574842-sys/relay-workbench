const kinds={skill:'技能',tool:'工具',github:'GitHub 事件'}
const states={done:'已完成',completed:'已完成',failed:'失败',paused:'已暂停',waiting:'等我确认',interrupted:'已中断',cancelled:'已取消',confirmed:'已确认',created:'新增',rejected:'已拒绝',sent:'已发送'}
const targets={run:['运行','run'],relay:['接力','canvas'],todo:['待办','todo'],report:['报告','report']}
function el(tag,text='',cls='') {
  const node=document.createElement(tag)
  node.textContent=text
  if(cls)node.className=cls
  return node
}
function panel(id,title) {
  const box=el('dialog')
  box.id=id
  box.setAttribute('aria-label',title)
  const header=el('div','','section-bar')
  const body=el('div','','panel-fields')
  const status=el('p','','muted')
  status.setAttribute('role','status')
  let busy=false
  const button=(title,fn,cls='secondary')=>{
    const b=el('button',title,cls)
    b.type='button'
    b.onclick=async()=>{
      if(busy)return
      busy=true
      b.disabled=true
      status.textContent=''
      try{await fn()}catch(e){status.textContent=e.message}
      finally{busy=false;b.disabled=false}
    }
    return b
  }
  header.append(el('h2',title),button('关闭',()=>box.close()))
  box.append(header,body,status)
  document.body.append(box)
  box.onclose=()=>box.remove()
  box.showModal()
  return {box,button,body,status}
}
function input(parent,label,name,value='',options) {
  const wrap=el('label',label)
  const field=el(options?'select':['task','input'].includes(name)?'textarea':'input')
  if(options)for(const [key,title] of Object.entries(options))field.add(new Option(title,key))
  field.name=name
  field.value=value
  if(field.tagName==='TEXTAREA')field.rows=4
  wrap.append(field)
  parent.append(wrap)
  return field
}
export async function projectKit({api,project,draft,started,labels}) {
  const {box,button,body,status}=panel('project-kit','技能与工具')
  const call=(action,item={},data={})=>api('project-kit',{action,project,id:item.id,version:item.version,...data})
  const back=()=>button('返回',()=>list())
  async function list(items) {
    items??=await call('list')
    body.replaceChildren(el('p','仅用于当前项目。技能填入草稿，工具调用需逐次批准。','muted'))
    const bar=el('div','','section-bar')
    for(const [kind,label] of Object.entries(kinds))bar.append(button('添加'+label,()=>edit({kind})))
    body.append(bar)
    for(const item of items){
      const group=el('section')
      group.append(el('strong',item.name),el('small',[kinds[item.kind],item.enabled?'已启用':'已停用',item.repo||item.url||labels[item.agent]].join(' · '),'muted'))
      if(item.kind==='github'&&item.enabled) {
        const endpoint=input(group,item.ready?'本机接收地址':'未检测到密钥，接收已阻止','endpoint',location.origin+'/api/events/github/'+item.version)
        endpoint.readOnly=true
        endpoint.onclick=()=>endpoint.select()
      }
      const actions=el('div','','section-bar')
      if(item.enabled&&item.kind!=='github')actions.append(button(item.kind==='tool'?'调用工具':'使用技能',()=>use(item)))
      actions.append(button('编辑',()=>edit(item)),button(item.enabled?'停用':'启用',async()=>list(await call('toggle',item))),
        button('删除',async()=>{if(confirm('删除「'+item.name+'」？'))await list(await call('remove',item))}))
      group.append(actions)
      body.append(group)
    }
  }
  function edit(item) {
    const {kind}=item
    body.replaceChildren(el('strong',(item.id?'编辑':'添加')+kinds[kind]))
    input(body,'名称','name',item.name)
    if(kind==='skill'){
      input(body,'Agent','agent',item.agent||'codex',Object.fromEntries(['codex','claude','dsh','antigravity'].map(k=>[k,labels[k]||k])))
      input(body,'任务模板，使用 {{input}} 引用本次输入','task',item.task)
    }else if(kind==='tool'){
      input(body,'接收 JSON 的 POST 地址','url',item.url)
      input(body,'可选密钥变量名，须以 RELAY_FLOW_ 开头','token',item.token)
      body.append(el('small','仅填写变量名。请勿在地址或输入中填写密钥。','muted'))
    }else{
      input(body,'仓库 owner/repo','repo',item.repo)
      input(body,'密钥环境变量名','secret',item.secret||'RELAY_EVENTS_GITHUB')
      body.append(el('small','在工作台环境变量和 GitHub Webhook 中设置同一密钥，至少 24 个字符。仅转发签名的 JSON 请求到本机接收地址。新建或重新打开的 Issue 和拉取请求会生成待办，需手动派活。编辑或停用后旧地址失效。','muted'))
    }
    const bar=el('div','','section-bar')
    bar.append(back(),button('保存',async()=>{
      const values=Object.fromEntries([...body.querySelectorAll('[name]')].map(f=>[f.name,f.value]))
      await list(await call('save',item,{kind,...values}))
    },'primary'))
    body.append(bar)
  }
  function use(item) {
    const tool=item.kind==='tool'
    body.replaceChildren(el('strong',item.name),el('p',tool?item.url:item.task,'muted'))
    const field=input(body,tool?'输入 JSON 对象，请勿包含密钥':'本次任务内容','input',tool?'{}':'')
    const bar=el('div','','section-bar')
    bar.append(back(),button(tool?'提交审批':'填入对话',async()=>{
      let data=field.value
      if(tool) {
        try{data=JSON.parse(data)}catch{throw Error('请输入有效的 JSON 对象。')}
        if(!data||typeof data!=='object'||Array.isArray(data))throw Error('请输入 JSON 对象。')
      }
      const result=await call('use',item,{input:data})
      if(tool)await started(result.batch)
      else draft(result.message)
      box.close()
    },'primary'))
    body.append(bar)
    field.focus()
  }
  try{await list()}catch(e){status.textContent=e.message}
}

export async function notices({api,open,projectName}) {
  const {box,button,body,status}=panel('notices','通知')
  async function list(before) {
    const {items,unread}=await api('notices',{action:'list',before})
    const count=el('div','','section-bar')
    count.append(el('strong',unread+' 条未读'),button('最新',()=>list()))
    body.replaceChildren(count)
    if(!items.length)body.append(el('p','暂无更多通知。','muted'))
    for(const item of items) {
      const [label,target]=targets[item.kind]
      const title=item.title||label+' #'+item.ref
      const deleted=item.kind==='todo'&&!item.title
      const row=button('',async()=>{
        await api('notices',{action:'read',id:item.id})
        if(deleted)return list(before)
        box.close()
        await open({project:item.project,cwd:item.cwd,id:item.ref,target,title})
      },'center-task')
      const meta=el('span','','center-task-body')
      meta.append(el('strong',(item.seen?'':'未读 · ')+title),el('small',[projectName(item.cwd),deleted?'已删除':states[item.state]||item.state,new Date(item.created.replace(' ','T')+'Z').toLocaleString()].join(' · ')))
      if(!deleted&&item.url)meta.append(el('small',item.url))
      row.append(meta)
      body.append(row)
    }
    if(items.length===80)body.append(button('更早通知',()=>list(items.at(-1).id)))
    box.scrollTop=0
  }
  try{await list()}catch(e){status.textContent=e.message}
}
