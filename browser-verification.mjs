import {createRequire} from 'node:module'
import {randomUUID} from 'node:crypto'
import {redactConnectionText} from './agent-connections.mjs'

export class BrowserFailure extends Error {}
export function requestedPreview(task,port) {
  const ref=/(?:浏览器验收|网页验收|验收网页|验收页面|browser check)\s*[：:]?\s*(https?:\/\/[^\s，。；、））<>"'，]+)/iu.exec(task)
  if(!ref) return
  let url
  try {url=new URL(ref[1])}catch{}
  if(!url||!['127.0.0.1','[::1]','localhost'].includes(url.hostname)||url.username||url.password||
    url.search||Number(url.port)<1024||[8739,port].includes(Number(url.port))||url.href.length>700)
    throw new BrowserFailure('网页验收仅支持带端口的本机开发页面，请去掉凭证和查询参数。')
  return url
}

export const checkPrompt='This task includes browser acceptance. Relay will launch a fresh browser after approval. Do NOT operate a browser yourself, do NOT claim the checks passed. Include one <relay-browser>{"steps":[{"click":"button text"},{"expect":"expected visible text"}]}</relay-browser> before the final project-todos block. Use only the requested actions in order, up to 8 steps. Supported steps are click (exact visible text), clickCss (unique CSS selector), expect (visible text) or visible (CSS selector). End with expect or visible. No scripts, no URLs in this block. If you cannot identify any assertion from the user task do not invent one.'
export function parseChecks(output) {
  const matches=[...output.matchAll(/<relay-browser>([\s\S]*?)<\/relay-browser>/g)]
  let steps
  try { if(matches.length===1)steps=JSON.parse(matches[0][1]).steps }catch{}
  if(!Array.isArray(steps)||!steps.length||steps.length>8) throw new BrowserFailure('没有收到有效的网页验收步骤，请写明操作与预期结果。')
  let validated=steps.map(step=>{
    const entries=Object.entries(step||{})
    const [action,value]=entries[0]||[]
    if(entries.length!==1||!['click','clickCss','expect','visible'].includes(action)||typeof value!=='string'||
      !value.trim()||value.length>140||/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value))
      throw new BrowserFailure('网页验收只接受短文本和 CSS 选择器。')
    return {action,value:value.trim()}
  })
  if(!['visible','expect'].includes(validated.at(-1).action))throw new BrowserFailure('网页验收缺少最终可见性检查。')
  return {steps:validated,output:output.replace(matches[0][0],'').trim()}
}

const labels={click:'点击文字',clickCss:'点击元素',expect:'核对文字',visible:'核对元素'}
export const actionLabel=step=>labels[step.action]+'「'+step.value+'」'
async function launchBrowser() {
  const load=createRequire(import.meta.url)
  let chromium
  try {({chromium}=load('playwright-core'))}
  catch {({chromium}=createRequire(new URL('./packaging/package.json',import.meta.url))('playwright-core'))}
  try{return await chromium.launch({channel:'msedge',headless:true,timeout:16000})}
  catch{throw new BrowserFailure('未能启动本机 Microsoft Edge。')}
}

export async function verifyPage({url,steps,signal,approve,progress,redact=redactConnectionText}) {
  const evidence={url:url.href,steps:steps.map(s=>({...s,label:actionLabel(s),state:'pending'})),errors:[],state:'pending'}
  const message=['打开本机页面 '+url.href,...evidence.steps.map((s,i)=>(i+1)+'. '+s.label),
    '本次使用独立浏览器，仅允许同源只读请求。保存验收截图和控制台错误到当前项目。'].join('\n')
  if(!await approve({id:randomUUID(),scope:'browser',message})||signal.aborted)
    return {evidence:{...evidence,state:'declined',error:'网页验收未获批准，未打开页面。'}}
  let browser,page,shot,timer,expired=false
  const close=()=>browser?.close().catch(()=>{})
  const fail=message=>{
    if(evidence.errors.length<12)evidence.errors.push(redact(message).replace(/https?:\/\/[^\s?]*\?[^\s]+/gi,'[含参数地址]').slice(0,420))
  }
  try {
    progress('启动独立浏览器')
    browser=await launchBrowser()
    if(signal.aborted)throw new BrowserFailure('已取消。')
    signal.addEventListener('abort',close,{once:true})
    timer=setTimeout(()=>{expired=true;close()},40000)
    const ctx=await browser.newContext({viewport:{width:1280,height:800},acceptDownloads:false,serviceWorkers:'block',locale:'zh-CN'})
    await ctx.route('**/*',route=>{
      const req=route.request()
      if(!['GET','HEAD'].includes(req.method())||new URL(req.url()).origin!==url.origin||req.redirectedFrom())return route.abort()
      return route.continue()
    })
    await ctx.routeWebSocket('**/*',socket=>socket.close())
    page=await ctx.newPage()
    page.setDefaultTimeout(4500)
    ctx.on('page',p=>{if(p!==page)void p.close().catch(()=>{})})
    page.on('dialog',d=>d.dismiss().catch(()=>{}))
    page.on('console',m=>{if(m.type()==='error')fail(m.text())})
    page.on('pageerror',e=>fail(e.message))
    const response=await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:10000})
    if(!response?.ok())throw new BrowserFailure('预览页面返回 '+(response?.status()??'无响应'))
    for(const [index,step] of evidence.steps.entries()) {
      progress('网页验收 '+(index+1)+'/'+steps.length+' · '+step.label)
      if(new URL(page.url()).origin!==url.origin) throw new BrowserFailure('页面已离开指定来源。')
      const {value,action}=step
      const locator=['clickCss','visible'].includes(action)?page.locator('css='+value):page.getByText(value,{exact:action==='click'})
      step.state='running'
      if(action==='clickCss'||action==='click')await locator.click()
      else await locator.first().waitFor({state:'visible'})
      step.state='done'
    }
    await page.waitForTimeout(200)
    if(new URL(page.url()).origin!==url.origin) throw new BrowserFailure('页面已离开指定来源。')
    evidence.state='done'
  }catch(error){
    const failed=evidence.steps.find(s=>s.state==='running')
    if(failed)failed.state='failed'
    evidence.state='failed'
    evidence.error=expired?'网页验收超时。':error instanceof BrowserFailure?error.message:
      failed?'未完成「'+failed.label+'」，请核对元素和页面状态。':'本机页面加载失败，请确认预览服务和浏览器可用。'
  }finally{
    if(page&&!page.isClosed()&&!signal.aborted) {
      try {shot=await page.screenshot({type:'jpeg',quality:86,timeout:4500,mask:[page.locator('input,textarea,[contenteditable]')]})}catch{}
    }
    signal.removeEventListener('abort',close)
    clearTimeout(timer)
    await close()
  }
  if(evidence.state==='done'&&(evidence.errors.length||!shot)) {
    evidence.state='failed'
    evidence.error=evidence.errors.length?'页面产生控制台或脚本错误。':'未获取到验收截图。'
  }
  if(signal.aborted) {evidence.state='cancelled';evidence.error='已停止网页验收。'}
  evidence.captured=Boolean(shot)
  return {evidence,shot}
}

export function createBrowserEvidence(db) {
  db.exec('CREATE TABLE IF NOT EXISTS browser_proof(run INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, image BLOB NOT NULL)')
  const insert=db.prepare('INSERT INTO browser_proof(run,image) VALUES (?,?)')
  const find=db.prepare('SELECT image FROM browser_proof p JOIN runs r ON r.id=p.run WHERE p.run=? AND r.project=?')
  return {
    record:(run,image)=>insert.run(run,image),
    get:(project,run)=>find.get(run,project)?.image,
  }
}
