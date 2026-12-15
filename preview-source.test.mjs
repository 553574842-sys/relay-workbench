import test from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises'
import {findPreviewSource,normalizePick} from './preview-source.mjs'

test('map an element to a template and a matching CSS rule in the chosen project',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'relay-preview-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  for(const folder of ['.history','node_modules','src']){
    await mkdir(join(dir,folder))
    await writeFile(join(dir,folder,'card.tsx'),'export default () => (\n  <button id="checkout" className="action">查看</button>\n)')
  }
  await writeFile(join(dir,'src','main.css'),'body {}\n\n.action { padding: 8px }')
  const {matches,scanned}=await findPreviewSource(dir,{tag:'button',id:'checkout',classes:['action'],label:'查看',matched:[{file:'main.css',selector:'.action'}]})
  assert.equal(scanned,2)
  assert.deepEqual(matches.map(m=>[m.file,m.line]),[['src/card.tsx',2],['src/main.css',3]])
  assert.ok(!JSON.stringify(matches).includes('<button'))
})
test('discard form values, unrelated style metadata and supplied file paths',()=>{
  const pick=normalizePick({tag:'input',label:'secret',value:'secret',styles:{cookie:'secret',padding:'10px'},path:'../.env'})
  assert.deepEqual(pick.styles,{padding:'10px'})
  assert.equal(pick.label,'')
  assert.ok(!JSON.stringify(pick).includes('secret'))
  assert.throws(()=>normalizePick({tag:'<script>'}))
})
