import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, lstatSync, readFileSync, readlinkSync, openSync, closeSync, fstatSync, writeSync, ftruncateSync, mkdirSync, mkdtempSync, realpathSync as fsRealpath, unlinkSync, rmdirSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'

// Git and fs.promises.realpath expand Windows 8.3 aliases. Use that same identity for every ownership check.
const realpathSync=fsRealpath.native

function git(cwd, args, { index, input, message = 'Git 操作失败' } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key]
  }
  if (index) env.GIT_INDEX_FILE = index
  const result = spawnSync('git', ['--literal-pathspecs', ...(process.platform==='win32'?['-c','core.longpaths=true']:[]), ...(index ? ['-c', 'core.splitIndex=false'] : []), ...args], {
    cwd, env, input, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000,
  })
  if (result.status !== 0 || result.error) {
    if (result.error?.code === 'ENOENT' && lstatSync(cwd,{throwIfNoEntry:false})?.isDirectory())
      throw Error('找不到 Git。请先安装 Git 并将 git 加入 PATH，再重新打开工作台使用独立工作区。')
    const detail = result.error?.message || result.stderr?.toString('utf8').trim()
    throw Error(message + (detail ? '\n' + detail.slice(0, 2000) : ''))
  }
  return result.stdout
}

const rootOf = (cwd, message) => realpathSync(git(cwd, ['rev-parse', '--show-toplevel'], { message }).toString('utf8').trim())
const revision = (cwd, ref) => git(cwd, ['rev-parse', '--verify', ref],
  { message: '独立工作区需要 Git 项目已有一次提交。' }).toString('utf8').trim()
const outside = subpath => isAbsolute(subpath) || subpath.split(sep)[0] === '..'

export function createGitWorkspace(cwd, storage, recordedBase) {
  const origin = rootOf(cwd, '请在 Git 项目里使用独立工作区。')
  const base = recordedBase ?? revision(cwd, 'HEAD')
  const subdir = relative(origin, realpathSync(cwd))
  mkdirSync(storage, { recursive: true })
  const folder = realpathSync(storage)
  const id = randomUUID()
  const root = join(folder, id)
  if (!outside(relative(origin, root))) throw Error('独立工作区需要存放在原 Git 项目目录之外。')
  const options = ['-c', 'core.hooksPath=' + root + '-no-hooks', '-c', 'submodule.recurse=false']
  // Git for Windows can reject the absolute GIT_DIR passed to the child checkout
  // even with core.longpaths. Run from the new worktree with implicit .git instead.
  const separate = process.platform === 'win32' && Buffer.byteLength(join(root, '.git')) >= 210
  git(origin, [...options, 'worktree', 'add', '--detach', ...(separate ? ['--no-checkout'] : []), '--', root, base],
    { message: '无法创建独立 Git 工作区。' })
  if (separate) {
    if (rootOf(root) !== root || revision(root, 'HEAD') !== base) throw Error('独立工作区路径或提交已变更。')
    git(root, [...options, 'read-tree', base], { message: '无法初始化独立工作区索引。' })
    git(root, [...options, 'checkout-index', '--all', '--index'], { message: '无法检出独立工作区文件。' })
  }
  return { id, origin, base, root, cwd: join(root, subdir), subdir }
}

export function validateRelayWorkspace(project, workspace, storage) {
  try {
    const root = realpathSync(workspace.root)
    const common = cwd => realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).toString().trim())
    if (root !== workspace.root || root !== join(realpathSync(storage), workspace.id) ||
        relative(realpathSync(storage), root) !== workspace.id || outside(workspace.id) || workspace.id.includes(sep) ||
        rootOf(root) !== root || common(root) !== common(project.cwd) ||
        rootOf(project.cwd) !== workspace.origin || join(root, workspace.subdir) !== realpathSync(workspace.cwd) ||
        relative(root, realpathSync(workspace.cwd)) !== workspace.subdir ||
        join(workspace.origin, workspace.subdir) !== realpathSync(project.cwd)) throw Error()
  } catch {
    throw Error('原独立工作区缺失、移动或不属于当前项目，已停止。请核对原目录后再继续。')
  }
}

function privateIndex(storage, run) {
  const directory = mkdtempSync(join(storage, 'index-'))
  const index = join(directory, 'entries')
  try { return run(index) }
  finally {
    for (const file of [index, index + '.lock']) {
      try { unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    rmdirSync(directory)
  }
}

function captureTree(root, base, storage, paths) {
  return privateIndex(storage, index => {
    git(root, ['read-tree', base], { index })
    if (!paths) git(root, ['add', '-A', '--', '.'], { index })
    else if (paths.length) git(root, ['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { index, input: paths.join('\0') + '\0' })
    return git(root, ['write-tree'], { index }).toString('utf8').trim()
  })
}

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-relative']

export function captureGitReview(workspace, storage) {
  const { root, base, subdir } = workspace
  if (rootOf(root) !== realpathSync(root)) throw Error('独立 Git 工作区已变更，无法生成审阅。')
  const tree = captureTree(root, base, storage)
  const raw = git(root, [...diffArgs, '--raw', '-z', base, tree, '--']).toString('utf8')
  const entries = raw ? raw.slice(0, -1).split('\0') : []
  const files = []
  for (let index = 0; index < entries.length; index += 2) {
    const [before, after, , , status] = entries[index].slice(1).split(' ')
    const path = entries[index + 1]
    if (before === '160000' || after === '160000') throw Error('暂不支持应用 Git 子模块指针改动。')
    if (subdir && !path.startsWith(subdir.replaceAll(sep, '/') + '/')) throw Error('独立工作区包含选定项目目录以外的改动。')
    files.push({ path, status })
  }
  const patch = git(root, [...diffArgs, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', base, tree, '--'])
  const token = createHash('sha256').update(workspace.id).update(base).update(tree).update(patch).digest('hex')
  return { tree, files, patch, token }
}

export function reviewSections(review) {
  const sections = Buffer.from(review.patch).toString('utf8').split(/(?=^diff --git )/m)
  if (sections.length !== review.files.length) throw Error('无法读取逐文件补丁。')
  return sections
}

export function reviewedFile(review, index) {
  if (!Number.isInteger(index) || !review.files[index]) throw Error('找不到待审阅的文件。')
  return { ...review.files[index], diff: reviewSections(review)[index] }
}

export function validateOriginalWorkspace(project, workspace) {
  const origin = rootOf(project.cwd, '找不到原 Git 工作区。')
  if (origin !== workspace.origin || revision(origin, 'HEAD') !== workspace.base) {
    throw Error('原项目的 Git 基线已变化，请先核对基线再应用。')
  }
  return origin
}

export function gitReviewAlreadyApplied(origin, workspace, review, storage) {
  if (review.files.some(file => file.status === 'A' && !lstatSync(join(origin, file.path), { throwIfNoEntry: false }))) return false
  return captureTree(origin, workspace.base, storage, review.files.map(file => file.path)) === review.tree
}

export function workspaceMatchesTree(workspace, tree, storage) {
  return captureTree(workspace.root, workspace.base, storage) === tree
}

export function createGitReviewerWorkspace(workspace, review, storage) {
  const copy = createGitWorkspace(join(workspace.origin, workspace.subdir), storage, workspace.base)
  applyGitReview(copy.root, review, storage)
  if (!workspaceMatchesTree(copy, review.tree, storage)) throw Error('审查目录的代码与待验收 Git 快照不一致。')
  return copy
}

// Only remove a detached, archived checkout. Recheck the disk tree and the
// index here, even if the user inspected the storage list moments earlier.
export function removeArchivedWorkspace(project, workspace, storage, review) {
  validateRelayWorkspace(project, workspace, storage)
  const { root, origin, base, id } = workspace
  if (!/^[a-f0-9-]{36}$/.test(id) || !review.tree || !review.token ||
      revision(root, 'HEAD') !== base ||
      git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim() !== 'HEAD' ||
      git(root, ['diff', '--cached', '--name-only', base]).length ||
      git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']).length ||
      git(root, ['ls-files', '--stage']).toString().match(/^160000 /m) ||
      !workspaceMatchesTree(workspace, review.tree, storage)) {
    throw Error('目录含额外文件、暂存内容或未归档的改动，已保留。')
  }
  const locked = git(root, ['worktree', 'list', '--porcelain', '-z']).toString().split('\0\0')
    .find(row => row.split('\0')[0] === 'worktree ' + root.replaceAll('\\', '/'))
  if (!locked || locked.includes('\0locked')) throw Error('此工作区未登记或已锁定。')
  // Git requires --force even when every local change exactly matches the archived patch.
  git(origin, ['worktree', 'remove', '--force', '--', root], { message: 'Git 未能移除此工作区。' })
}

export function reviewStart(workspace, storage) {
  return captureTree(workspace.root, workspace.base, storage)
}

export function changedInStep(workspace, storage, before, after) {
  const tree = after ?? reviewStart(workspace, storage)
  if (before === tree) return []
  return git(workspace.root, [...diffArgs, '--name-only', '-z', before, tree, '--'])
    .toString('utf8').split('\0').filter(Boolean).slice(0, 1000)
}

// Compare the bytes on disk as well as the Git tree. Clean filters can hide
// local changes (including line ending edits) from a Git-only comparison.
export function applicationFiles(origin, review) {
  return review.files.map(({ path }) => {
    const name = join(origin, path)
    if (outside(relative(origin, name))) throw Error('文件位于项目目录之外。')
    const info = lstatSync(name, { throwIfNoEntry: false })
    if (!info) return null
    if (fsRealpath(join(name, '..')) !== join(name, '..')) throw Error('文件目录已重定向。')
    if (!info.isFile() && !info.isSymbolicLink()) throw Error('目标文件类型已变化。')
    const hash = createHash('sha256').update(String(info.mode) + ':')
    return hash.update(info.isSymbolicLink() ? readlinkSync(name) : readFileSync(name)).digest('hex')
  })
}

function verifyIndex(origin, review) {
  const staged = new Set(git(origin, [...diffArgs, '--cached', '--name-only', '-z', 'HEAD', '--']).toString().split('\0'))
  if (review.files.some(file => staged.has(file.path))) throw Error('涉及的文件已暂存，请先核对原项目。')
}

// Git may normalize LF/CRLF during checkout. Restore only a byte sequence
// whose mode and contents match the pre-application digest exactly.
function restoreLineEndings(name, expected) {
  const stat = lstatSync(name, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || !expected) return
  const fd = openSync(name, 'r+')
  try {
    const info = fstatSync(fd)
    if (stat.ino !== info.ino || stat.dev !== info.dev) return
    const bytes = readFileSync(fd)
    if (bytes.includes(0)) return
    const lf = bytes.toString('latin1').replaceAll('\r\n', '\n')
    for (const raw of [lf, lf.replaceAll('\n', '\r\n')]) {
      const data = Buffer.from(raw, 'latin1')
      if (createHash('sha256').update(String(info.mode) + ':').update(data).digest('hex') !== expected) continue
      let offset = 0
      while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset, offset)
      ftruncateSync(fd, data.length)
      return
    }
  } finally { closeSync(fd) }
}

export function reverseGitReview(origin, workspace, review, storage, expected, original) {
  verifyIndex(origin, review)
  const current = applicationFiles(origin, review)
  if (!current.length || JSON.stringify(current) !== JSON.stringify(expected)) throw Error('应用后文件已变化，已保留现有内容。')
  privateIndex(storage, index => {
    git(origin, ['read-tree', workspace.base], { index })
    git(origin, ['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { index, input: review.files.map(f => f.path).join('\0') + '\0' })
    if (git(origin, ['write-tree'], { index }).toString().trim() !== review.tree)
      throw Error('当前内容与应用快照不一致，已停止撤销。')
    const args = ['apply', '--reverse', '--index', '--whitespace=nowarn']
    const options = { index, input: review.patch, message: '撤销检查失败，目标文件可能存在冲突。' }
    git(origin, [...args, '--check', '-'], options)
    git(origin, [...args, '-'], options)
    if (git(origin, [...diffArgs, '--cached', '--name-only', '-z', workspace.base], { index }).length)
      throw Error('撤销后与原快照不符，请核对项目。')
  })
  if (original) applicationFiles(origin, review).forEach((hash, index) => {
    if (hash !== original[index]) restoreLineEndings(join(origin, review.files[index].path), original[index])
  })
}

// Refresh only a private copy. A touched and restored file can have stale
// timestamps even when its content matches. Never add paths to the index.
function withReviewIndex(origin, storage, run) {
  const original = git(origin, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).toString('utf8').trim()
  return privateIndex(storage, index => {
    copyFileSync(original, index)
    git(origin, ['update-index', '-q', '--refresh'], { index })
    return run(index)
  })
}

export function checkGitReview(origin, review, storage = tmpdir()) {
  verifyIndex(origin, review)
  if (review.patch.length) withReviewIndex(origin, storage, index => {
    git(origin, ['apply', '--check', '--index', '--whitespace=nowarn', '-'],
      { index, input: review.patch, message: '原项目的待应用文件存在改动或冲突。请核对后重试。' })
  })
}

export function applyGitReview(origin, review, storage) {
  if (!review.patch.length) return
  withReviewIndex(origin, storage, index => {
    git(origin, ['apply', '--index', '--whitespace=nowarn', '-'], { index, input: review.patch, message: '应用审阅补丁失败。' })
  })
}
