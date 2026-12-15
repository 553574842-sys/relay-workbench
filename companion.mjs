import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { createHash, randomBytes, timingSafeEqual, X509Certificate, createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { once } from 'node:events'

const loopback = '127.0.0.1'
const page = readFileSync(new URL('./assets/companion.html',import.meta.url))
const code = page.toString('utf8').match(/<script>([\s\S]*?)<\/script>/)[1].replaceAll('\r\n','\n')
const scriptHash = createHash('sha256').update(code).digest('base64')
const matches = (a,b) => typeof a === 'string' && typeof b === 'string' && b.length > 0 &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b))

// Direct LAN access requires a preconfigured certificate for the selected private IP.
// The desktop API, certificates and filesystem are never served by this listener.
function endpoints() {
  const options = new Map([[loopback,null]])
  const folder = process.env.WORKBENCH_COMPANION_TLS
  if (!folder || !isAbsolute(folder) || /^(?:\\\\|\/\/)/.test(folder)) return options
  try {
    const cert = readFileSync(join(folder,'cert.pem'))
    const key = readFileSync(join(folder,'key.pem'))
    const leaf = new X509Certificate(cert)
    if (!leaf.checkPrivateKey(createPrivateKey(key)) || Date.now() < Date.parse(leaf.validFrom) ||
        Date.now()+900000 > Date.parse(leaf.validTo)) return options
    for (const {address,family,internal} of Object.values(networkInterfaces()).flat()) {
      if (family==='IPv4' && !internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) && leaf.checkIP(address))
        options.set(address,{key,cert,minVersion:'TLSv1.2'})
    }
  } catch { /* No fallback to cleartext LAN. */ }
  return options
}

const allowedAgents = new Set(['codex','claude','dsh','antigravity','localtest','flow','grokbot'])
export function projectStatus(rows, project) {
  return rows.filter(r=>r.project===project).slice(0,80).map(row=>({
    id:row.id, kind:row.kind, status:row.status, stage:Number.isInteger(row.stage)?row.stage+1:null,
    agents:row.agents.filter(agent=>allowedAgents.has(agent)),
  }))
}

export function createCompanion({list,now=Date.now}) {
  let current
  function close() {
    if (!current) return
    const retiring = current
    current = null
    clearTimeout(retiring.timer)
    retiring.server.close()
    retiring.server.closeAllConnections()
  }
  const live = session => session && session===current && now()<session.expires
  function info() {
    if (current && !live(current)) close()
    if (!current) return {enabled:false, addresses:[...endpoints().keys()]}
    const {origin,project,expires,code,action,spent,outcome}=current
    return {enabled:true,origin,project,expires,code,paired:!code,permission:action?.label,spent,outcome}
  }

  async function open({address,project,action}) {
    if (current) throw Error('请先关闭已有设备连接。')
    const options = endpoints()
    if (!options.has(address) || !Number.isSafeInteger(project) || project<1) throw Error('项目或监听地址不可用。')
    const tls=options.get(address)
    const s = {project,action,expires:now()+900000,attempts:0,code:randomBytes(6).toString('hex').toUpperCase(),spent:false}
    const handle = async (req,res) => {
      const send = (code,body={}) => {
        if (res.destroyed) return
        res.writeHead(code,{
          'Content-Type':body===page?'text/html; charset=utf-8':'application/json; charset=utf-8',
          'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
          'Cross-Origin-Resource-Policy':'same-origin',
          'Content-Security-Policy':"default-src 'none'; connect-src 'self'; script-src 'sha256-" + scriptHash + "'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
        })
        res.end(body===page?page:JSON.stringify(body))
      }
      try {
        if (!live(s) || !s.host || req.headers.host !== s.host) return send(403)
        if (req.method==='GET' && req.url==='/') return send(200,page)
        if (req.method!=='POST' || req.headers.origin!==s.origin || req.headers['transfer-encoding'] ||
            Number(req.headers['content-length']||0)!==0) return send(403)
        if (req.url==='/pair') {
          if (!s.code) return send(409)
          if (!matches(req.headers['x-relay-pair'],s.code)) {
            if (++s.attempts>=5) { s.code=null; s.expires=0; setImmediate(()=>{if(current===s)close()}) }
            return send(403)
          }
          s.token=randomBytes(32).toString('hex')
          s.session=randomBytes(16).toString('hex')
          s.code=null
          return send(200,{token:s.token,session:s.session,remainingMs:s.expires-now()})
        }
        // A reconnect first checks that the port still belongs to this pairing.
        // The public session ID is never accepted as a credential.
        if (req.url==='/session' && s.session) return send(200,{session:s.session})
        if (!matches(req.headers.authorization,s.token && 'Bearer '+s.token)) return send(403)
        if (req.url==='/leave') {
          s.expires=0
          res.once('finish',()=>{if(current===s)close()})
          return send(200)
        }
        if (req.url==='/execute') {
          if (!s.action || s.spent) return send(403)
          s.spent=true
          s.outcome='正在处理'
          try {
            s.outcome=await s.action.execute(()=>live(s))
          } catch { s.outcome='未执行成功，请在电脑核对项目、工作流和连接后重新授权。' }
        } else if (req.url!=='/status') return send(404)
        if (!live(s)) return send(403)
        send(200,{project:s.project,expires:s.expires,permission:s.action?.label,spent:s.spent,
          outcome:s.outcome,tasks:projectStatus(list(),s.project)})
      } catch { send(500) }
    }
    s.server=tls ? https(tls,handle) : http(handle)
    s.server.maxConnections=12
    s.server.headersTimeout=8000
    s.server.requestTimeout=10000
    s.server.setTimeout(15000, socket=>socket.destroy())
    current=s
    try {
      s.server.listen(0,address)
      await once(s.server,'listening')
      if (!live(s)) throw Error()
      s.host=address+':'+s.server.address().port
      s.origin=(tls?'https://':'http://')+s.host
      s.timer=setTimeout(()=>{if(current===s)close()},900000).unref()
      s.server.on('error',()=>{if(current===s)close()})
      return info()
    } catch {
      if (current===s) close()
      throw Error('无法开启设备连接，请重新核对所选地址。')
    }
  }
  return {open,info,close,active:()=>!!current}
}
