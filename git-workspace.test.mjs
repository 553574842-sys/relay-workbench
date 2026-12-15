import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { applicationFiles, changedInStep, reviewStart, reverseGitReview, applyGitReview, captureGitReview, checkGitReview, createGitReviewerWorkspace, createGitWorkspace, gitReviewAlreadyApplied,
  reviewedFile, validateOriginalWorkspace, workspaceMatchesTree } from './git-workspace.mjs'

const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.error?.message || result.stderr)
  return result.stdout
}

function setup(t) {
  const temporary = realpathSync(tmpdir())
  const home = mkdtempSync(join(temporary, 'relay-git-test-'))
  t.after(async () => {
    const path = realpathSync(home)
    assert.equal(dirname(path), temporary)
    await rm(path, { recursive: true, force: true, maxRetries: 4 })
  })
  const repo = join(home, '原 项目')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, 'config', 'core.autocrlf', 'true')
  writeFileSync(join(repo, 'change.txt'), 'before\r\n')
  writeFileSync(join(repo, 'remove.txt'), 'old\r\n')
  writeFileSync(join(repo, 'untouched.txt'), 'original\r\n')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Relay Test', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Initial')
  return { repo, storage: join(home, '隔离 目录') }
}

test('deep storage paths support an independent reviewer with the exact writer snapshot', t => {
  const {repo, storage} = setup(t)
  const deep = join(storage, 'path-' + 'a'.repeat(Math.max(1, 175 - realpathSync.native(dirname(storage)).length)))
  const writer = createGitWorkspace(repo, deep)
  assert.ok(writer.root.length >= 220)
  assert.equal(readFileSync(join(writer.root, 'change.txt'), 'utf8'), 'before\r\n')
  writeFileSync(join(writer.root, 'change.txt'), 'changed\r\n')
  const review = captureGitReview(writer, deep)
  const reader = createGitReviewerWorkspace(writer, review, deep)
  assert.notEqual(reader.root, writer.root)
  assert.equal(readFileSync(join(reader.root, 'change.txt'), 'utf8'), 'changed\r\n')
  assert.equal(readFileSync(join(repo, 'change.txt'), 'utf8'), 'before\r\n')
  assert.equal(git(repo, 'status', '--porcelain'), '')
})

test('revert checks every path, preserves the real index and separates later work', t => {
  const { repo, storage } = setup(t)
  const workspace = createGitWorkspace(repo, storage)
  const start = reviewStart(workspace, storage)
  writeFileSync(join(workspace.root, 'change.txt'), 'from agent\r\n')
  writeFileSync(join(workspace.root, '新文件.txt'), 'created\r\n')
  unlinkSync(join(workspace.root, 'remove.txt'))
  const review = captureGitReview(workspace, storage)
  assert.deepEqual(changedInStep(workspace, storage, start, review.tree).sort(), ['change.txt','remove.txt','新文件.txt'])
  const before = applicationFiles(repo, review)
  checkGitReview(repo, review)
  applyGitReview(repo, review, storage)
  const after = applicationFiles(repo, review)
  writeFileSync(join(repo, 'untouched.txt'), 'local work\r\n')
  git(repo, 'add', 'untouched.txt')
  const userIndex = git(repo, 'diff', '--cached')
  const undo = () => reverseGitReview(repo, workspace, review, storage, after)
  writeFileSync(join(repo, 'change.txt'), 'from agent\n')
  assert.throws(undo, /文件已变化/)
  writeFileSync(join(repo, 'change.txt'), 'from agent\r\n')
  git(repo, 'add', 'change.txt')
  assert.throws(undo, /已暂存/)
  git(repo, 'restore', '--staged', '--', 'change.txt')
  undo()
  assert.deepEqual(applicationFiles(repo, review), before)
  assert.equal(git(repo, 'diff', '--cached'), userIndex)
  assert.throws(undo)
})

test('review seals added, deleted and changed files, then applies exactly that set without staging it', t => {
  const { repo, storage } = setup(t)
  const workspace = createGitWorkspace(repo, storage)
  writeFileSync(join(workspace.root, 'change.txt'), 'reviewed\r\n')
  writeFileSync(join(workspace.root, '新 文件.txt'), 'new file\r\n')
  unlinkSync(join(workspace.root, 'remove.txt'))
  const review = captureGitReview(workspace, storage)
  const statuses = Object.fromEntries(review.files.map(({ path, status }) => [path, status]))
  assert.deepEqual(statuses, { 'change.txt': 'M', 'remove.txt': 'D', '新 文件.txt': 'A' })
  assert.match(reviewedFile(review, review.files.findIndex(file => file.path === 'change.txt')).diff, /\+reviewed/)
  assert.equal(readFileSync(join(repo, 'change.txt'), 'utf8'), 'before\r\n')
  assert.ok(existsSync(join(repo, 'remove.txt')))
  assert.ok(!existsSync(join(repo, '新 文件.txt')))

  writeFileSync(join(repo, 'untouched.txt'), 'user staging\r\n')
  git(repo, 'add', 'untouched.txt')
  const userIndex = git(repo, 'diff', '--cached')
  writeFileSync(join(workspace.root, 'change.txt'), 'late unreviewed edit\r\n')
  const origin = validateOriginalWorkspace({ cwd: repo }, workspace)
  assert.equal(gitReviewAlreadyApplied(origin, workspace, review, storage), false)
  checkGitReview(origin, review)
  applyGitReview(origin, review, storage)
  assert.equal(readFileSync(join(repo, 'change.txt'), 'utf8'), 'reviewed\r\n')
  assert.ok(!existsSync(join(repo, 'remove.txt')))
  assert.equal(readFileSync(join(repo, '新 文件.txt'), 'utf8'), 'new file\r\n')
  assert.equal(git(repo, 'diff', '--cached'), userIndex)
  assert.equal(gitReviewAlreadyApplied(origin, workspace, review, storage), true)
})

test('refuses touched-file conflicts or a changed base without applying other files', t => {
  const { repo, storage } = setup(t)
  const workspace = createGitWorkspace(repo, storage)
  writeFileSync(join(workspace.root, 'change.txt'), 'agent\r\n')
  writeFileSync(join(workspace.root, 'untouched.txt'), 'another proposed file\r\n')
  const review = captureGitReview(workspace, storage)
  writeFileSync(join(repo, 'change.txt'), 'new user edit\r\n')
  assert.throws(() => checkGitReview(repo, review), /存在改动或冲突/)
  assert.equal(readFileSync(join(repo, 'change.txt'), 'utf8'), 'new user edit\r\n')
  assert.equal(readFileSync(join(repo, 'untouched.txt'), 'utf8'), 'original\r\n')
  git(repo, 'add', 'change.txt')
  git(repo, '-c', 'user.name=Relay Test', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Changed baseline')
  assert.throws(() => validateOriginalWorkspace({ cwd: repo }, workspace), /Git 基线已变化/)
})

test('both reviewer worktrees get the frozen tree with independent files', t => {
  const { repo, storage } = setup(t)
  const writer = createGitWorkspace(repo, storage)
  writeFileSync(join(writer.root, 'change.txt'), 'reviewable\r\n')
  writeFileSync(join(writer.root, 'new.txt'), 'added\r\n')
  const frozen = captureGitReview(writer, storage)
  writeFileSync(join(writer.root, 'change.txt'), 'later writer edit\r\n')
  const dsh = createGitReviewerWorkspace(writer, frozen, storage)
  const agy = createGitReviewerWorkspace(writer, frozen, storage)
  assert.notEqual(dsh.cwd, agy.cwd)
  assert.ok(workspaceMatchesTree(dsh, frozen.tree, storage))
  assert.ok(workspaceMatchesTree(agy, frozen.tree, storage))
  writeFileSync(join(dsh.root, 'change.txt'), 'unapproved edit\r\n')
  assert.ok(!workspaceMatchesTree(dsh, frozen.tree, storage))
  assert.ok(workspaceMatchesTree(agy, frozen.tree, storage))
  assert.equal(readFileSync(join(repo, 'change.txt'), 'utf8'), 'before\r\n')
  assert.ok(!existsSync(join(repo, 'new.txt')))
})
