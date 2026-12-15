import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {providerHealth,reviewPosition,reviewArbitration} from './review-safety.mjs'

test('provider window isolates revisions, expires short streaks and outlives restart without sharing failures',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    let now=1
    const health=providerHealth(db,()=>now)
    const fail=()=>health.record('claude','a',{code:'network'})
    fail(); fail()
    now+=600001
    fail(); fail()
    assert.equal(health.block('claude','a'),undefined)
    health.record('claude','a',{success:true})
    fail();fail()
    health.record('claude','a',{code:'permission'})
    assert.equal(health.block('claude','a'),undefined)
    fail()
    health.record('claude','a',{success:true})
    now+=3600000
    assert.equal(providerHealth(db,()=>now).block('claude','a').count,3)
    assert.equal(health.block('claude','b'),undefined)
    assert.equal(health.block('dsh','a'),undefined)
    health.record('claude','a',{success:true,probe:true})
    assert.equal(health.block('claude','a'),undefined)
  } finally { db.close() }
})

test('unknown review votes require human review and older tasks have no extra gate',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    const gate=reviewArbitration(db)
    const review={token:'x',tree:'t'}
    const row={workspace:{tree:'t'},tests:'passed'}
    assert.equal(gate.inspect(2,review,[row,row]),null)
    assert.equal(reviewPosition({review:{vote:'approve'}}).vote,'unknown')
    const runs=[{...row,id:41,position:reviewPosition()},{...row,id:42,position:reviewPosition({review:{vote:'approve',reason:'clear'}})}]
    assert.throws(()=>gate.check(2,review,runs),/不完整/)
    const {snapshot}=gate.inspect(2,review,runs)
    gate.resolve(2,review,runs,{snapshot,token:'x',confirm:true,note:'read both'})
    gate.check(2,review,runs)
    assert.throws(()=>gate.check(2,{...review,token:'y'},runs))
    assert.throws(()=>gate.check(3,review,runs))
  } finally {db.close()}
})
