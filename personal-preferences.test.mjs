import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createPersonalPreferences} from './personal-preferences.mjs'

test('preferences are opt-in and cannot carry project data, permissions or prior values after revocation', t => {
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const prefs=createPersonalPreferences(db)
  assert.deepEqual(prefs.read().text,[])
  const changes={choices:{language:'zh',progress:'facts'},revision:0}
  assert.throws(()=>prefs.save(changes))
  for(const choices of [{language:'private'}, {cwd:'X'}, {access:'write'}, {language:'__proto__'}, {language:['zh']}]){
    assert.throws(()=>prefs.save({...changes,choices,confirm:true}))
  }
  const first=prefs.save({...changes,confirm:true})
  assert.deepEqual(first.text,['用简体中文回复','区分事实、推测和尚未验证的信息'])
  assert.deepEqual(createPersonalPreferences(db).read(),first)
  assert.throws(()=>prefs.save({...changes,confirm:true}))
  assert.deepEqual(prefs.save({choices:{},revision:1,confirm:true}).text,[])
  assert.equal(prefs.read().revision,2)
})
