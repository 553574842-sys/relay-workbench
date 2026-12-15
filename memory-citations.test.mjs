import assert from 'node:assert/strict'
import test from 'node:test'
import {verifyCitations} from './memory-citations.mjs'

test('separates sent IDs, declared use, quoted source verification and stale claims', () => {
  const hit={kind:'memory',id:7,version:2,title:'备份保留七天',sources:[{kind:'todo',id:15}]}
  const cite={id:7,version:2,quote:'保留七天',kind:'todo',source:15}
  const report=(claims,live=()=>true)=>verifyCitations([hit],[7],claims,live)
  const invalid=[{kind:'run'},{version:1},{id:33},{quote:'保留三天'},{source:2},{quote:' '},{quote:'七'}]
  const audit=report([null,cite,cite,...invalid.map(change=>({...cite,...change}))])
  assert.deepEqual(audit,{supplied:true,invalid:8,verified:[{id:7,version:2,kind:'todo',source:15}]})
  assert.equal(report([cite],()=>false).invalid,1)
  assert.equal(verifyCitations([hit],[],[cite],()=>true).invalid,1)
  assert.deepEqual(report(),{verified:[],invalid:0,supplied:false})
})
