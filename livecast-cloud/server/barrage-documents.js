import { randomUUID } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { fail, id, object } from './validation.js'
import { requireSet } from './profiles.js'
import { requirePlatformAdmin } from './admin.js'
import { getProgram, publicProgram, checkProgramRevision } from './programs.js'
import { boundedMultipart } from './assets.js'

const MAX_BYTES = 2 * 1024 * 1024
const MAX_TEXT = 50000
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const decoder = new TextDecoder('utf-8', { fatal: true })
const crcTable = Array.from({ length: 256 }, (_, value) => {
 for(let bit=0;bit<8;bit++)value=(value&1)?(0xedb88320^(value>>>1)):(value>>>1)
 return value>>>0
})
function crc32(bytes){
 let value=0xffffffff
 for(const byte of bytes)value=crcTable[(value^byte)&255]^(value>>>8)
 return (value^0xffffffff)>>>0
}
function decode(bytes){
 try{return decoder.decode(bytes)}catch{fail(400,'文档必须使用有效的 UTF-8 编码')}
}
function cleanText(value){
 const result=value.replace(/^\uFEFF/,'').trim()
 if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(result))fail(400,'资料中包含不可打印控制字符')
 if(!result||result.length>MAX_TEXT)fail(400,'资料正文须为 1 至 50000 个字符，请缩小文件后重试')
 return result
}
function xmlText(xml){
 if(/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(xml)||!/<w:document(?:\s|>)/.test(xml))fail(400,'不支持的 Word 文档结构')
 const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}
 const chunks=[]
 const tokens=/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(?:tab|br|cr)\b[^>]*\/\s*>|<\/w:p\s*>/g
 for(const match of xml.matchAll(tokens)){
  if(match[1]===undefined){chunks.push(match[0].startsWith('<w:tab')?'\t':'\n');continue}
  if(/<|&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(match[1]))fail(400,'Word 文档正文 XML 无效')
  chunks.push(match[1].replace(/&(?:([a-z]+)|#(\d+)|#x([0-9a-fA-F]+));/g,(_all,named,decimal,hex)=>{
   if(named)return entities[named]
   const code=decimal?Number(decimal):parseInt(hex,16)
   if(!Number.isInteger(code)||code<1||code>0x10ffff||(code>=0xd800&&code<=0xdfff))fail(400,'Word 文档包含无效字符')
   return String.fromCodePoint(code)
  }))
 }
 return cleanText(chunks.join(''))
}
// Bounded ZIP reader: only the main document is inflated, never written/executed.
// Reject encryption, ZIP64, duplicate entries, truncated archives and bad CRCs.
function extractDocx(buffer){
 try{
  if(buffer.length<22)throw Error()
  let end=-1
  for(let pos=buffer.length-22;pos>=Math.max(0,buffer.length-65557);pos--){
   if(buffer.readUInt32LE(pos)===0x06054b50&&pos+22+buffer.readUInt16LE(pos+20)===buffer.length){end=pos;break}
  }
  if(end<0||buffer.readUInt16LE(end+4)||buffer.readUInt16LE(end+6))throw Error()
  const count=buffer.readUInt16LE(end+10),offset=buffer.readUInt32LE(end+16),size=buffer.readUInt32LE(end+12)
  if(!count||count>1024||count!==buffer.readUInt16LE(end+8)||offset+size!==end)throw Error()
  let cursor=offset,document=null,total=0
  const names=new Set()
  for(let i=0;i<count;i++){
   if(cursor+46>end||buffer.readUInt32LE(cursor)!==0x02014b50)throw Error()
   const flags=buffer.readUInt16LE(cursor+8),method=buffer.readUInt16LE(cursor+10),crc=buffer.readUInt32LE(cursor+16)
   const compressed=buffer.readUInt32LE(cursor+20),uncompressed=buffer.readUInt32LE(cursor+24)
   const nameLength=buffer.readUInt16LE(cursor+28),extra=buffer.readUInt16LE(cursor+30),comment=buffer.readUInt16LE(cursor+32),local=buffer.readUInt32LE(cursor+42)
   const next=cursor+46+nameLength+extra+comment
   if(next>end||flags&0x41||![0,8].includes(method)||buffer.readUInt16LE(cursor+34)||compressed===0xffffffff||uncompressed===0xffffffff||local===0xffffffff)throw Error()
   total+=uncompressed
   if(total>16*MAX_BYTES)throw Error()
   const name=decode(buffer.subarray(cursor+46,cursor+46+nameLength))
   if(names.has(name)||name.includes('..')||name.includes('\\')||name.startsWith('/')||name.includes('\0'))throw Error()
   names.add(name)
   if(local+30>offset||buffer.readUInt32LE(local)!==0x04034b50||buffer.readUInt16LE(local+6)!==flags||buffer.readUInt16LE(local+8)!==method)throw Error()
   const localNameLength=buffer.readUInt16LE(local+26),localExtra=buffer.readUInt16LE(local+28)
   const start=local+30+localNameLength+localExtra
   if(start+compressed>offset||localNameLength!==nameLength||!buffer.subarray(local+30,local+30+localNameLength).equals(buffer.subarray(cursor+46,cursor+46+nameLength)))throw Error()
   if(name==='word/document.xml'){
    if(uncompressed>MAX_BYTES||compressed>MAX_BYTES)throw Error()
    const input=buffer.subarray(start,start+compressed)
    const content=method===8?inflateRawSync(input,{maxOutputLength:MAX_BYTES}):input
    if(content.length!==uncompressed||crc32(content)!==crc)throw Error()
    document=decode(content)
   }
   cursor=next
  }
  if(cursor!==end||!names.has('[Content_Types].xml')||!document)throw Error()
  return xmlText(document)
 }catch(error){if(error.statusCode)throw error;fail(400,'无法解析此 DOCX，请上传有效的未加密 Word 文档（正文解压后不超过 2 MiB）')}
}
function parseDocument(file){
 if(!file?.bytes.length)fail(400,'请选择资料文件')
 if(typeof file.name!=='string'||file.name.length>160||/[\x00-\x1f\x7f/\\]/.test(file.name))fail(400,'资料文件名称无效')
 if(file.bytes.length>MAX_BYTES)fail(413,'资料文件不能超过 2 MiB')
 const extension=/\.(txt|docx)$/i.exec(file.name)?.[1].toLowerCase()
 const mime=extension==='txt'?'text/plain':extension==='docx'?DOCX:null
 if(!mime||![mime,'application/octet-stream'].includes(file.mime))fail(400,'仅支持 TXT 或 DOCX 资料文件')
 return {...file,mime,body:extension==='txt'?cleanText(decode(file.bytes)):extractDocx(file.bytes)}
}
export async function registerBarrageDocuments(app){
 let active=0
 const tenants=new Set()
 for(const admin of [false,true]){
  const path=admin?'/api/v1/admin/customers/:tenantId/sets/:roomId/barrage-knowledge':'/api/v1/rooms/:roomId/barrage-knowledge'
  async function scope(request){
   if(admin)await requirePlatformAdmin(app.database,request.auth.userId)
   return {tenantId:admin?id(request.params.tenantId):request.auth.tenantId,roomId:id(request.params.roomId)}
  }
  async function mutate(request,revision,file){
   const {tenantId,roomId}=await scope(request),eventType=admin?'admin.configuration_updated':'configuration.updated'
   await app.audit.prepare({tenantId,eventType})
   const result=await app.database.withTenant(tenantId,async tx=>{
    if(admin)await requirePlatformAdmin(tx,request.auth.userId,{lock:true})
    await tx.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE',[tenantId])
    await requireSet(tx,tenantId,roomId,{lock:true})
    const before=await getProgram(tx,tenantId,roomId)
    checkProgramRevision(revision,before.revision)
    if(file){
     await tx.query(`INSERT INTO room_barrage_documents(tenant_id,room_id,id,name,mime,bytes,extracted_text) VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(tenant_id,room_id) DO UPDATE SET id=EXCLUDED.id,name=EXCLUDED.name,mime=EXCLUDED.mime,bytes=EXCLUDED.bytes,extracted_text=EXCLUDED.extracted_text,created_at=now()`,[tenantId,roomId,randomUUID(),file.name,file.mime,file.bytes,file.body])
    }else await tx.query('DELETE FROM room_barrage_documents WHERE tenant_id=$1 AND room_id=$2',[tenantId,roomId])
    await tx.query(`INSERT INTO room_programs(tenant_id,room_id,barrage_knowledge_source,revision) VALUES($1,$2,$3,$4)
     ON CONFLICT(tenant_id,room_id) DO UPDATE SET barrage_knowledge_source=EXCLUDED.barrage_knowledge_source,revision=EXCLUDED.revision`,[tenantId,roomId,file?'file':'none',before.revision+1])
    await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:request.auth.userId,targetId:roomId,eventType,revision:before.revision+1,outcome:'success'})
    return {program:publicProgram(await getProgram(tx,tenantId,roomId))}
   })
   request.roomProgramAffects='barrage'
   app.onRoomProgramChanged?.({tenantId,roomId,affects:'barrage'})
   return result
  }
  app.post(path,{config:{allowMultipart:true,rateLimit:{max:10,timeWindow:'1 minute'}},preParsing:boundedMultipart},async(request,reply)=>{
   reply.header('Cache-Control','private, no-store')
   const {tenantId,roomId}=await scope(request)
   if(!request.isMultipart())fail(415,'请使用 multipart/form-data 上传资料')
   if(typeof request.query.revision!=='string'||!/^\d{1,16}$/.test(request.query.revision)||!Number.isSafeInteger(Number(request.query.revision)))fail(400,'上传须携带当前资料版本 revision')
   if(Number(request.headers['content-length'])>MAX_BYTES+65536)fail(413,'资料上传请求不能超过 2 MiB')
   await app.database.withTenant(tenantId,tx=>requireSet(tx,tenantId,roomId))
   if(active>=4||tenants.has(tenantId))fail(429,'资料上传繁忙，请稍后重试')
   active++;tenants.add(tenantId)
   try{
    let file
    for await(const part of request.parts({limits:{fileSize:MAX_BYTES,files:1,fields:0,parts:1}})){
     if(part.type!=='file'||part.fieldname!=='file'||file)fail(400,'上传仅接受一个 file 文件字段')
     file={name:part.filename,mime:part.mimetype,bytes:await part.toBuffer()}
    }
    return reply.code(201).send(await mutate(request,Number(request.query.revision),parseDocument(file)))
   }finally{active--;tenants.delete(tenantId)}
  })
  app.delete(path,async(request,reply)=>{
   reply.header('Cache-Control','private, no-store')
   object(request.body,['revision'],['revision'])
   return mutate(request,request.body.revision,null)
  })
  app.get(`${path}/content`,async(request,reply)=>{
   const {tenantId,roomId}=await scope(request)
   const file=await app.database.withTenant(tenantId,async tx=>{
    if(admin)await requirePlatformAdmin(tx,request.auth.userId)
    await requireSet(tx,tenantId,roomId)
    return (await tx.query('SELECT name,bytes FROM room_barrage_documents WHERE tenant_id=$1 AND room_id=$2',[tenantId,roomId])).rows[0]
   })
   if(!file)fail(404,'未找到资料文件')
   const name=encodeURIComponent(file.name).replace(/[!'()*]/g,c=>`%${c.charCodeAt(0).toString(16).toUpperCase()}`)
   return reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff')
    .header('Content-Type','application/octet-stream').header('Content-Disposition',`attachment; filename="knowledge"; filename*=UTF-8''${name}`).send(Buffer.from(file.bytes))
  })
 }
}
