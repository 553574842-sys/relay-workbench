import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'

export const repository='553574842-sys/relay-workbench'
const latest='https://api.github.com/repos/'+repository+'/releases/latest'
const previews='https://api.github.com/repos/'+repository+'/releases?per_page=30'
const versionPattern=/^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-beta\.([1-9]\d{0,5}))?$/
export const betaVersion=tag=>typeof tag==='string' && Boolean(versionPattern.exec(tag)?.[4])
const sha=/^[a-f0-9]{64}$/
const commit=/^[a-f0-9]{40}$/
export const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
export const fileHash=file=>hash(readFileSync(file))
export function newer(candidate,installed){
  const parse=tag=>{
    const match=versionPattern.exec(tag)
    if(!match)throw Error('无法识别版本号。')
    return [...match.slice(1,4).map(Number),match[4]?Number(match[4]):Infinity]
  }
  const a=parse(candidate),b=parse(installed)
  const pos=a.findIndex((part,i)=>part!==b[i])
  return pos>=0 && a[pos]>b[pos]
}

async function download(url,limit,expected,request) {
  const response=await request(url,{signal:AbortSignal.timeout(limit>1000000?150000:15000),
    credentials:'omit',headers:{'User-Agent':'RelayWorkbench-Updater','Accept':url===latest||url===previews?'application/vnd.github+json':'application/octet-stream'}})
  if(url===latest&&response.status===404)return null
  if(!response.ok)throw Error('GitHub 发布通道返回 HTTP '+response.status+'。')
  const chunks=[]
  let size=0
  for await(const chunk of response.body){
    size+=chunk.length
    if(size>limit)throw Error('下载超过大小限制。')
    chunks.push(chunk)
  }
  const bytes=Buffer.concat(chunks)
  if(expected && (size!==limit || hash(bytes)!==expected))throw Error('文件长度或 SHA-256 校验失败，未安装。')
  return bytes
}

function asset(release,name,max){
  const found=release.assets?.filter(item=>item.name===name)
  const url='https://github.com/'+repository+'/releases/download/'+release.tag_name+'/'+name
  const file=found?.[0]
  if(found?.length!==1 || file.browser_download_url!==url || file.state!=='uploaded' ||
    !Number.isSafeInteger(file.size)||file.size<1||file.size>max||!/^sha256:[a-f0-9]{64}$/.test(file.digest))
    throw Error('发布文件或校验信息不完整。')
  return {url,size:file.size,sha256:file.digest.slice(7)}
}

export function releaseChannel(request=fetch) {
  async function check(current) {
    const beta=betaVersion(current)
    const data=await download(beta?previews:latest,1024*1024,null,request)
    if(!data)return null
    const feed=JSON.parse(data)
    // These editions use separate profiles. Never migrate channels implicitly.
    const release=beta ? feed.reduce((best,r)=>!r.draft&&r.prerelease===true&&betaVersion(r.tag_name)
      &&newer(r.tag_name,best?.tag_name||current)?r:best,null) : feed
    if(!release||release.draft||Boolean(release.prerelease)!==beta||betaVersion(release.tag_name)!==beta||
      !newer(release.tag_name,current))return null
    const binary=asset(release,'RelayWorkbench.exe',200*1024*1024)
    const proof=asset(release,'release.json',8192)
    const manifest=JSON.parse(await download(proof.url,proof.size,proof.sha256,request))
    if(manifest.version!==release.tag_name || manifest.sha256!==binary.sha256 || !sha.test(manifest.bundle) ||
      !commit.test(manifest.commit) || manifest.portable!==true || manifest.platform!=='win-x64' || manifest.schema!==1)
      throw Error('版本、提交或程序校验值不一致，已保留当前版本。')
    return {version:manifest.version,commit:manifest.commit,bundle:manifest.bundle,...binary}
  }
  async function fetchPackage(info) {
    const url='https://github.com/'+repository+'/releases/download/'+info.version+'/RelayWorkbench.exe'
    if(!versionPattern.test(info.version)||url!==info.url||!sha.test(info.sha256))throw Error('无效的发布地址。')
    return download(url,info.size,info.sha256,request)
  }
  return {check,fetchPackage}
}
