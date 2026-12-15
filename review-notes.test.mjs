import test from 'node:test'
import assert from 'node:assert/strict'
import { diffPage, lineAnchors, resolveNotes, revisionSteps } from './review-notes.mjs'

const first = [
  'diff --git a/a.js b/a.js', '--- a/a.js', '+++ b/a.js',
  '@@ -1,3 +1,3 @@', ' context', '-gone', '+new', ' tail',
  '@@ -24 +24,2 @@ func', '-old', '\\ No newline at end of file', '+added', '+extra', '',
].join('\n')
const second = 'diff --git a/b.js b/b.js\n@@ -0,0 +1 @@\n+second\n'
const review = { files: [{path:'a.js'}, {path:'b.js'}], patch:Buffer.from(first + second) }
const notes = [{file:0,row:5,text:'恢复旧值',path:'injected',code:'forged'}, {file:1,row:2,text:'第二项'}]

test('review anchors distinguish old and new sides, context, multiple hunks and metadata', () => {
  const anchors = lineAnchors(first)
  assert.deepEqual(anchors[5], {line:2,removed:true})
  assert.deepEqual(anchors[6], {line:2,removed:false})
  assert.equal(anchors[7].line,3)
  assert.equal(anchors[12].line,25)
  for (const i of [0,1,2,3,8,10,13]) assert.equal(anchors[i],undefined)
  assert.deepEqual(lineAnchors('GIT binary patch\nliteral 5\n+a\n'),{})
})

test('one multi-file task uses server-side file names, content and locations only', () => {
  const saved = resolveNotes(review,notes)
  assert.deepEqual(saved[0], {file:0,row:5,path:'a.js',line:2,removed:true,code:'gone',text:'恢复旧值'})
  assert.equal(saved[1].path,'b.js')
  const steps = revisionSteps(8,'abcd',saved)
  assert.deepEqual(steps.map(x=>[x.agent,x.mode]),[['codex','write'],['dsh','review'],['antigravity','review']])
  assert.match(steps[0].task,/恢复旧值.*\n.*第二项/)
  assert.doesNotMatch(steps[0].task,/forged|injected/)
})

test('large files page within a single hunk and still resolve absolute patch rows', () => {
  const diff = 'diff --git a/demo b/demo\n@@ -0,0 +1,2100 @@\n' +
    Array.from({length:2100},(_,i)=>'+line '+(i+1)).join('\n')
  const a=diffPage(diff,0), b=diffPage(diff,1500), c=diffPage(diff,2000)
  assert.equal(a.diff+b.diff+c.diff,diff)
  assert.equal(b.from,a.next)
  assert.equal(b.previous,0)
  assert.equal(c.previous,b.from)
  assert.equal(c.next,null)
  assert.equal(b.anchors[1500].line,1499)
  assert.equal(Object.keys(b.anchors).length,1000)
  const [note]=resolveNotes({files:[{path:'demo'}],patch:Buffer.from(diff)},[{file:0,row:1500,text:'edit'}])
  assert.equal(note.code,'line 1499')
  assert.throws(()=>diffPage(diff,9000))
})

test('malformed batches fail as a whole', () => {
  for (const bad of [{file:2},{row:1},{row:1.5},{row:-1},{text:'  '},{text:'x'.repeat(1001)}])
    assert.throws(()=>resolveNotes(review,[notes[0],{...notes[1],...bad}]))
  for (const bad of [null,[],[null],[notes[0],notes[0]]]) assert.throws(()=>resolveNotes(review,bad))
})
