import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createProjectSearch } from './project-search.mjs'

function searchFixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE runs (id INTEGER PRIMARY KEY, project INTEGER, task TEXT, status TEXT, error TEXT, output TEXT);
    CREATE TABLE todos (id INTEGER PRIMARY KEY, project INTEGER, title TEXT, state TEXT, source INTEGER, evidence TEXT);
  `)
  return { db, search: createProjectSearch(db) }
}

test('finds an uppercase UI tag in the body of a completed run', t => {
  const { db, search } = searchFixture(t)
  db.prepare("INSERT INTO runs VALUES (1, 1, 'Render desktop preview', 'done', '', ?)").run('Rendered the UI snapshot')
  const matches = search(1, 'ui')
  assert.deepEqual(matches.map(({ kind, id }) => [kind, id]), [['run', 1]])
  assert.match(matches[0].excerpt, /UI snapshot/)
})

test('finds an uppercase DB tag in a run error', t => {
  const { db, search } = searchFixture(t)
  db.prepare("INSERT INTO runs VALUES (1, 1, 'Sync billing exports', 'failed', ?, '')").run('Connection refused: DB timeout')
  const matches = search(1, 'db')
  assert.deepEqual(matches.map(({ kind, id }) => [kind, id]), [['run', 1]])
  assert.match(matches[0].excerpt, /DB timeout/)
  assert.deepEqual(search(1, 'db', { automatic: true }), [])
})

test('finds a run after it leaves the running state', t => {
  const { db, search } = searchFixture(t)
  db.prepare("INSERT INTO runs VALUES (1, 1, 'Build release', 'running', '', '')").run()
  assert.deepEqual(search(1, 'checksum bundle'), [])
  db.prepare("UPDATE runs SET status = 'done', output = ? WHERE id = 1").run('Wrote the checksum bundle')
  const matches = search(1, 'checksum bundle')
  assert.deepEqual(matches.map(({ kind, id }) => [kind, id]), [['run', 1]])
  assert.equal(matches[0].excerpt, 'Wrote the checksum bundle')
})

test('keeps uppercase DB matches in the selected project', t => {
  const { db, search } = searchFixture(t)
  db.prepare("INSERT INTO runs VALUES (1, 1, 'Sync billing exports', 'failed', ?, '')").run('Connection refused: DB timeout')
  db.prepare("INSERT INTO runs VALUES (2, 2, 'Mirror billing exports', 'failed', ?, '')").run('Connection refused: DB timeout')
  assert.deepEqual(search(1, 'db').map(({ kind, id }) => [kind, id]), [['run', 1]])
  assert.deepEqual(search(2, 'db').map(({ kind, id }) => [kind, id]), [['run', 2]])
})
