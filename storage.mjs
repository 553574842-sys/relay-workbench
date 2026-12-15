import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { removeArchivedWorkspace } from './git-workspace.mjs'

const versionId = /^[a-f0-9]{64}$/
const workspaceId = /^[a-f0-9-]{36}$/
const labels = { waiting: '等待确认', paused: '已暂停', failed: '失败现场', interrupted: '已中断',
  running: '运行中', confirmed: '已确认', rejected: '已拒绝', revised: '已交回返工' }
const execute = promisify(execFile)

function child(parent, id) {
  const path = join(parent, id)
  if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() ||
      relative(realpathSync(parent), realpathSync(path)) !== id) throw Error('目录已移动，拒绝清理。')
  return path
}

async function measure(path) {
  let bytes = 0
  for (const file of await readdir(path, { withFileTypes: true })) {
    if (file.isSymbolicLink()) throw Error('含链接，保留此目录。')
    const full = join(path, file.name)
    bytes += file.isDirectory() ? await measure(full) : (await lstat(full)).size
  }
  return bytes
}

// Windows already returns file lengths with each directory enumeration.
// Avoid opening every file again for a separate stat on large npm trees.
async function windowsSizes(items) {
  if (process.platform !== 'win32' || !items.length) return
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
public static class RelaySize {
    public static long Measure(DirectoryInfo root) {
        long total = 0;
        if ((root.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
        foreach (FileSystemInfo file in root.EnumerateFileSystemInfos()) {
            if ((file.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
            total += file is DirectoryInfo ? Measure((DirectoryInfo)file) : ((FileInfo)file).Length;
        }
        return total;
    }
}
'@
foreach ($folder in (ConvertFrom-Json -InputObject $env:RELAY_SIZE_TARGETS)) {
  try { [RelaySize]::Measure([IO.DirectoryInfo]$folder) }
  catch { -1 }
}`
  try {
    const {stdout} = await execute('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script], {
      windowsHide:true, timeout:45000, env:{...process.env, RELAY_SIZE_TARGETS:JSON.stringify(items.map(item => item.root))},
    })
    const values = stdout.trim().split(/\r?\n/).map(Number)
    if (values.length === items.length && values.every(Number.isSafeInteger)) return values
  } catch { /* Standard Node enumeration works on hosts without Add-Type. */ }
}

async function liveVersions() {
  if (process.platform !== 'win32') return null
  try {
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'\nGet-Process -Name node | ForEach-Object { if (!$_.Path) { throw 'unknown' }; Split-Path -Leaf (Split-Path -Parent $_.Path) }"],
    { windowsHide: true, timeout: 10000 })
    return new Set(stdout.trim().split(/\r?\n/))
  } catch { return null }
}

export function createStorage(db, storage, bundle) {
  const versions = join(process.env.LOCALAPPDATA || '', 'RelayWorkbench', 'runtime')
  const writerRows = db.prepare(`SELECT b.id, b.status, p.cwd, c.setup, g.summary, g.applying, length(g.patch) AS size
    FROM relay_batches b JOIN relay_checkpoints c ON c.batch=b.id JOIN projects p ON p.id=b.project
    LEFT JOIN relay_git_reviews g ON g.batch=b.id WHERE json_type(c.setup,'$.workspace')='object' ORDER BY b.id DESC`)
  const reviewerRows = db.prepare(`SELECT m.run, json_extract(r.report,'$.reviewWorkspace') AS workspace
    FROM relay_members m JOIN run_reports r ON m.run=r.run WHERE m.batch=? AND json_type(r.report,'$.reviewWorkspace')='object'`)

  function checkouts() {
    const items = new Map()
    if (!existsSync(storage) || lstatSync(storage).isSymbolicLink()) return items
    for (const row of writerRows.all()) {
      const writer = JSON.parse(row.setup).workspace
      const review = row.summary && JSON.parse(row.summary)
      const entries = [{ id: writer.id, label: '修改目录', tree: review?.tree }]
      for (const saved of reviewerRows.all(row.id)) {
        const { directory, tree } = JSON.parse(saved.workspace)
        const id = relative(realpathSync.native(storage), directory).split(/[\\/]/)[0]
        if (workspaceId.test(id)) entries.push({ id, label: '审查 #' + saved.run, tree })
      }
      for (const entry of entries) {
        if (!workspaceId.test(entry.id) || !existsSync(join(storage,entry.id))) continue
        let root
        try { root = child(storage, entry.id) } catch { continue }
        const previous = items.get(entry.id)
        const archived = row.status === 'confirmed' && !row.applying && row.size != null &&
          review?.token && entry.tree === review.tree
        const workspace = { ...writer, id:entry.id, root, cwd:join(root,writer.subdir) }
        const reason = previous?.reason || (!archived ? labels[row.status] || '未归档' : '')
        items.set(entry.id, { id:entry.id, label:'接力 #' + row.id + ' · ' + entry.label, reason, root,
          remove: () => removeArchivedWorkspace({cwd:row.cwd}, workspace, storage, review) })
      }
    }
    for (const id of readdirSync(storage)) {
      if (!workspaceId.test(id) || items.has(id)) continue
      try { items.set(id, {id, root:child(storage,id), label:'未关联目录 ' + id.slice(0,8), reason:'保留待核对'}) } catch {}
    }
    return items
  }

  async function packages() {
    const items = new Map()
    if (!versionId.test(bundle) || !existsSync(versions) || lstatSync(versions).isSymbolicLink() ||
        dirname(realpathSync(process.execPath)) !== realpathSync(join(versions, bundle))) return items
    const running = await liveVersions()
    const ids = readdirSync(versions).filter(id => versionId.test(id))
      .sort((a,b) => lstatSync(join(versions,b)).birthtimeMs - lstatSync(join(versions,a)).birthtimeMs)
    const rollback = ids.filter(id => id !== bundle).slice(0, 2)
    for (const id of ids) {
      let root
      try { root = child(versions,id) } catch { continue }
      const stock = ['node.exe','node_modules','npm.cmd','npx.cmd','desktop','workbench','LICENSE','tools']
      const valid = readdirSync(root).every(name => stock.includes(name)) && existsSync(join(root,'workbench','server.mjs')) &&
        existsSync(join(root,'node.exe'))
      const reason = id === bundle ? '当前版本' : rollback.includes(id) ? '保留回滚' : !valid || !running ? '保留待核对' :
        running.has(id) ? '正在使用' : ''
      items.set(id,{id, label:'版本 ' + id.slice(0,12),root,reason,remove:async()=>{
        if (child(versions,id) !== root || basename(root) !== id) throw Error('目录已改变。')
        await rm(root, { recursive:true, maxRetries:2 })
      }})
    }
    return items
  }

  async function list(overview = false) {
    const items = [...checkouts().values(), ...(await packages()).values()]
    if (overview) return items.map(({id,label,reason}) => ({id,label,reason}))
    const sizes = items.length > 5 && await windowsSizes(items)
    if (sizes) return items.map(({id,label,reason},index) => sizes[index] >= 0
      ? { id,label,reason,bytes:sizes[index] } : { id,label,reason:'无法完整核对，已保留' })
    const results = []
    for (const {id,label,root,reason} of items) {
      try { results.push({id,label,reason,bytes:await measure(root)}) }
      catch { results.push({id,label,reason:'无法完整核对，已保留'}) }
    }
    return results
  }

  async function remove(id, bytes) {
    const lookup = async () => (versionId.test(id) ? await packages() : checkouts()).get(id)
    const item = await lookup()
    if (!item || item.reason || await measure(item.root) !== bytes) throw Error('目录已变化或受保护，请重新查看。')
    const fresh = await lookup()
    if (!fresh || fresh.reason || item.root !== fresh.root) throw Error('目录状态已变化。')
    await fresh.remove()
  }
  return { list, remove }
}
