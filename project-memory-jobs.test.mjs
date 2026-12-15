import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createMemoryJobs } from './project-memory-jobs.mjs'

test('closing the server cancels pending memory work before SQLite statements are finalized', async () => {
  let reads = 0
  const db = { exec() {}, prepare() { return { all() { reads++; return [] } } } }
  const jobs = createMemoryJobs(db, {}, () => false, () => {}, 1)
  jobs.wake()
  jobs.close()
  jobs.wake()
  await sleep(20)
  assert.equal(reads, 0)
  const restarted = createMemoryJobs(db, {}, () => false, () => {}, 1)
  restarted.wake()
  await sleep(20)
  restarted.close()
  assert.equal(reads, 1)
})
