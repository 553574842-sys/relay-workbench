import {createHash} from 'node:crypto'
import {crc32} from 'node:zlib'
import {compileCanvas} from './workflow-graph.mjs'

export const maxImageBytes=16*1024*1024

export function imageTask(prompt) {
  if(typeof prompt!=='string'||!prompt.trim()||prompt.length>4000)throw Error('请填写 1 到 4000 字的图片提示词。')
  // Bind the chat text once. Braces in a user's prompt are literal data.
  const {steps,canvas}=compileCanvas({entry:'image',inputs:{prompt:prompt.trim()},
    start:{x:24,y:80},end:{x:620,y:80},nodes:[
      {id:'image',agent:'flow',op:'image',mode:'review',prompt:'{{input.prompt}}',x:280,y:80,pass:'end',fail:null}
    ]})
  return {name:'Midjourney · 手动导入',steps,canvas,isolated:false,human:false}
}

function png(data) {
  let dimensions, pixels=false
  for(let i=8;i+12<=data.length;) {
    const size=data.readUInt32BE(i), type=data.toString('latin1',i+4,i+8), end=i+8+size
    if(end+4>data.length||crc32(data.subarray(i+4,end))!==data.readUInt32BE(end))return
    if(i===8) {
      if(type!=='IHDR'||size!==13)return
      dimensions=[data.readUInt32BE(16),data.readUInt32BE(20)]
    } else if(type==='IHDR'||type==='acTL')return
    if(type==='IDAT'&&size)pixels=true
    if(type==='IEND')return pixels&&!size&&end+4===data.length?dimensions:undefined
    i=end+4
  }
}

function jpeg(data) {
  if(data.readUInt16BE(data.length-2)!==0xffd9)return
  let dimensions
  for(let i=2;i+4<data.length;) {
    if(data[i++]!==255)return
    while(data[i]===255)i++
    if(i+3>data.length)return
    const marker=data[i++], size=data.readUInt16BE(i)
    if(size<2||i+size>data.length)return
    if([0xc0,0xc1,0xc2].includes(marker)&&size>=8) dimensions=[data.readUInt16BE(i+5),data.readUInt16BE(i+3)]
    if(marker===0xda&&size>=6&&i+size<data.length-2)return dimensions
    i+=size
  }
}

function webp(data) {
  if(data.readUInt32LE(4)+8!==data.length||data.toString('latin1',8,12)!=='WEBP')return
  let dimensions,canvas
  for(let i=12;i<data.length;) {
    if(i+8>data.length)return
    const type=data.toString('latin1',i,i+4), n=data.readUInt32LE(i+4)
    i+=8
    if(i+n+(n%2)>data.length||type==='ANIM'||type==='ANMF')return
    if(type==='VP8X'&&n===10)canvas=[1+data.readUIntLE(i+4,3),1+data.readUIntLE(i+7,3)]
    if(type==='VP8 '||type==='VP8L') {
      if(dimensions)return
      if(type==='VP8 '&&n>10&&data.readUIntBE(i+3,3)===0x9d012a) dimensions=[data.readUInt16LE(i+6)&16383,data.readUInt16LE(i+8)&16383]
      else if(type==='VP8L'&&n>5&&data[i]===47) {
        const bits=data.readUInt32LE(i+1)
        dimensions=[1+(bits&16383),1+((bits>>>14)&16383)]
      } else return
    }
    i+=n+(n%2)
  }
  if(!canvas||String(dimensions)===String(canvas))return dimensions
}

// Only serve raster bytes. Never accept a path, URL, filename or client-supplied MIME type.
export function inspectImage(data) {
  if(!Buffer.isBuffer(data)||data.length<24||data.length>maxImageBytes)throw Error('请导入不超过 16 MB 的图片。')
  const [type,dimensions]=data.toString('hex',0,8)==='89504e470d0a1a0a'?['image/png',png(data)]:
    data.readUInt16BE(0)===0xffd8?['image/jpeg',jpeg(data)]:
    data.toString('latin1',0,4)==='RIFF'?['image/webp',webp(data)]:[]
  const [width,height]=dimensions||[]
  if(!width||!height)throw Error('请使用完整的静态 PNG、JPEG 或 WebP 图片。')
  if(width>8192||height>8192||width*height>32000000)throw Error('图片过大，单边最多 8192 像素，总计最多 3200 万像素。')
  return {type,width,height,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}
}
