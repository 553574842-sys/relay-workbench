// CLI protocol fixture for the portable smoke test. Never bundled with the desktop.
import {createInterface} from 'node:readline'
import {dirname,join,basename} from 'node:path'
import {readFileSync,realpathSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'

const args=process.argv.slice(2)
if(args.includes('--version')){
  console.log('0.0.1-fixture')
  process.exit(0)
}
const cwd=realpathSync.native(process.cwd())
const root=realpathSync.native(process.env.WORKBENCH_DATA)
assert.match(basename(root),/^relay-desktop-smoke-[a-zA-Z0-9]+$/)
assert.equal(dirname(cwd),join(root,'git-workspaces'))
const file=join(cwd,'fixture.mjs')
const send=event=>console.log(JSON.stringify(event))
if(args.includes('app-server')){
  for await (const line of createInterface({input:process.stdin})){
    const {id,method}=JSON.parse(line)
    if(method==='initialized') continue
    if(method==='initialize')send({id,result:{}})
    else if(method==='thread/start')send({id,result:{thread:{id:'smoke-thread'}}})
    else if(method==='turn/start'){
      assert.equal(readFileSync(file,'utf8').trim(),'export default 0')
      writeFileSync(file,'export default 1\n')
      send({id,result:{turn:{id:'smoke-turn'}}})
      send({method:'item/completed',params:{item:{type:'agentMessage',text:'Portable fixture edited.'}}})
      send({method:'turn/completed',params:{turn:{id:'smoke-turn',status:'completed'}}})
    }else throw Error('Unexpected protocol request')
  }
}else if(args.includes('stream-json')){
  for await(const chunk of process.stdin) { /* drain the test prompt */ }
  assert.equal(readFileSync(file,'utf8').trim(),'export default 1')
  send({type:'result',is_error:false,result:'Portable fixture reviewed.'})
}else throw Error('Unexpected fixture command')
