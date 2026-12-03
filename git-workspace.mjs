import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

function git(cwd, args, { index, input, message = 'Git 操作失败' } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key]
  }
  if (index) env.GIT_INDEX_FILE = index
  const result = spawnSync('git', ['--literal-pathspecs', ...(index ? ['-c', 'core.splitIndex=false'] : []), ...args], {
    cwd, env, input, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000,
  })
  if (result.status !== 0 || result.error) {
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
  git(origin, ['-c', 'core.hooksPath=' + root + '-no-hooks', '-c', 'submodule.recurse=false', 'worktree', 'add', '--detach', '--', root, base],
    { message: '无法创建独立 Git 工作区。' })
  return { id, origin, base, root, cwd: join(root, subdir), subdir }
}

function privateIndex(storage, run) {
  const directory = mkdtempSync(join(storage, 'index-'))
  const index = join(directory, 'entries')
  try { return run(index) }
  finally {
    rmSync(index, { force: true })
    rmSync(index + '.lock', { force: true })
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

export function reviewedFile(review, index) {
  if (!Number.isInteger(index) || !review.files[index]) throw Error('找不到待审阅的文件。')
  const sections = Buffer.from(review.patch).toString('utf8').split(/(?=^diff --git )/m)
  if (sections.length !== review.files.length) throw Error('无法读取逐文件补丁。')
  return { ...review.files[index], diff: sections[index] }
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

export function checkGitReview(origin, review) {
  if (review.patch.length) git(origin, ['apply', '--check', '--index', '--whitespace=nowarn', '-'],
    { input: review.patch, message: '原项目的待应用文件存在改动或冲突。请核对后重试。' })
}

export function applyGitReview(origin, review, storage) {
  if (!review.patch.length) return
  // An alternate index gives Git its text conversion and conflict checks without staging the user's changes.
  const original = git(origin, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).toString('utf8').trim()
  privateIndex(storage, index => {
    copyFileSync(original, index)
    git(origin, ['apply', '--index', '--whitespace=nowarn', '-'], { index, input: review.patch, message: '应用审阅补丁失败。' })
  })
}
